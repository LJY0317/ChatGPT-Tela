import { createHash } from "node:crypto";
import { randomUUID } from "node:crypto";
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { WEB_OBSERVATION_DIAGNOSTIC_REASONS } from "./web-observation-reasons";
import { PRODUCT_IDENTIFIERS } from "./product-identity";

const LOG_FILE_BYTES = 4 * 1024 * 1024;
const LOG_TOTAL_BYTES = 32 * 1024 * 1024;
export const DIAGNOSTIC_LIMITS = Object.freeze({ tailBytes: 4 * 1024 * 1024, scanBytes: 96 * 1024 * 1024, timeline: 128,
  logFileBytes: LOG_FILE_BYTES, logBytes: LOG_TOTAL_BYTES, logSegments: 128, logAgeMs: 30 * 86400000,
  incidentBytes: 16 * 1024 * 1024, incidentCount: 1000, incidentAgeMs: 30 * 86400000,
  privateBytes: 64 * 1024 * 1024, privateFileBytes: 8 * 1024 * 1024, privateAgeMs: 7 * 86400000 });
// Incident writes are event-driven. Coalesce directory-wide retention/index
// maintenance across a burst instead of rescanning the whole store per write.
const pendingIncidentMaintenance = new Set<string>();
let incidentMaintenanceScheduled = false;
function scheduleIncidentMaintenance(root: string): void {
  pendingIncidentMaintenance.add(root);
  if (incidentMaintenanceScheduled) return;
  incidentMaintenanceScheduled = true;
  setImmediate(() => {
    incidentMaintenanceScheduled = false;
    const roots = [...pendingIncidentMaintenance];
    pendingIncidentMaintenance.clear();
    for (const target of roots) {
      try { listDiagnosticIncidents(target); } catch { /* Retention/index maintenance is diagnostic-only. */ }
    }
  });
}
/** Active logs plus owned historical segments, with bounded retention. */
export function diagnosticLogPaths(path: string): string[] {
  const name = basename(path), root = dirname(path);
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`^${escaped}\\.(?:[0-9]+|[0-9]+-[a-f0-9-]+)$`);
  try {
    return [path, ...readdirSync(root).filter(n => pattern.test(n)).map(n => join(root, n))
      .filter(p => { const s = lstatSync(p); return s.isFile() && !s.isSymbolicLink(); })
      .sort((a,b) => lstatSync(b).mtimeMs-lstatSync(a).mtimeMs)];
  } catch { return [path]; }
}

/** One event-driven directory budget shared by the service logs. Active files stay open. */
export function pruneDiagnosticLogs(path: string, now = Date.now()): void {
  const root = dirname(path), bases = new Set([basename(path), "update.diagnostics.jsonl", ...["gateway","chat","web"]
    .flatMap(service => [`${service}.diagnostics.jsonl`, `${service}.log.diagnostics.jsonl`])]);
  const files = [...bases].flatMap(base => diagnosticLogPaths(join(root, base))).flatMap(p => {
    try { const s = lstatSync(p); return s.isFile() && !s.isSymbolicLink() ? [{path:p, size:s.size, time:s.mtimeMs, active:bases.has(basename(p))}] : []; }
    catch { return []; }
  });
  let bytes = files.filter(f=>f.active).reduce((n,f)=>n+f.size,0);
  let segments = 0;
  for (const file of files.filter(f=>!f.active).sort((a,b)=>b.time-a.time)) {
    if (now-file.time>DIAGNOSTIC_LIMITS.logAgeMs || bytes+file.size>DIAGNOSTIC_LIMITS.logBytes || segments>=DIAGNOSTIC_LIMITS.logSegments) rmSync(file.path);
    else { bytes+=file.size; segments++; }
  }
}

export interface StructuralDiagnosticEvent { readonly ts: string; readonly event: string; readonly stage: string; readonly [key: string]: string | number | boolean; }
const SAFE_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const FORBIDDEN = /(prompt|path|url|uri|secret|email|content|command|output|argument|authorization|cookie|raw_|token|workspace_id|account_id|user_id|session_id|turn_id|thread_id)/i;
const FINGERPRINT = /^[a-f0-9]{24}$/;
const SAFE_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
const SAFE_ERROR_KINDS = new Set(["abort", "timeout", "type_error", "range_error", "syntax_error", "reference_error", "uri_error", "aggregate_error", "coded_error", "error", "non_error", "other_error"]);
const SAFE_PROOF_STAGES = new Set(["account", "model-discovery", "connector", "readiness"]);
const RETAINED_KINDS = new Set(["system", "developer", "user", "assistant", "tool-call", "tool-result", "configuration", "steering", "end"]);
/** Closed, payload-free substage vocabulary for a failed Native-to-Web context plan. */
export const WEB_CONTEXT_PLANNER_STAGES = [
  "request_parse", "model_route", "retained_context", "native_continuity",
  "logical_projection", "checkpoint_lookup", "checkpoint_production",
  "physical_context_fit", "media_binding", "settlement",
] as const;
export type WebContextPlannerStage = typeof WEB_CONTEXT_PLANNER_STAGES[number];
const SAFE_WEB_CONTEXT_PLANNER_STAGES = new Set<string>(WEB_CONTEXT_PLANNER_STAGES);
export function isWebContextPlannerStage(value: unknown): value is WebContextPlannerStage {
  return typeof value === "string" && SAFE_WEB_CONTEXT_PLANNER_STAGES.has(value);
}
export const WEB_CONTEXT_PLANNER_SUBSTAGES = [
  "checkpoint_lookup_started", "working_checkpoint_scope", "working_checkpoint_cache_read",
  "working_checkpoint_publication_read", "working_checkpoint_candidate_selection",
  "working_checkpoint_maintenance_preflight", "working_checkpoint_model_production",
  "working_checkpoint_result_validation", "working_checkpoint_journal_publish",
  "working_checkpoint_cache_publish", "request_checkpoint_cache_read",
  "request_checkpoint_candidate_selection",
] as const;
export type WebContextPlannerSubstage = typeof WEB_CONTEXT_PLANNER_SUBSTAGES[number];
const SAFE_WEB_CONTEXT_PLANNER_SUBSTAGES = new Set<string>(WEB_CONTEXT_PLANNER_SUBSTAGES);
export function isWebContextPlannerSubstage(value: unknown): value is WebContextPlannerSubstage {
  return typeof value === "string" && SAFE_WEB_CONTEXT_PLANNER_SUBSTAGES.has(value);
}
const STRINGS = new Set(["cancellation_source", "observation_failure", "failure_class", "failure_stage", "service", "capability", "turn_phase", "assistant_phase", "context_mode", "approval_mode", "outcome", "network_kind", "method_class", "resource_class", "reason_class", "first_reason_class", "ownership_reason", "delivery", "trigger", "state", "phase", "boundary", "mode", "kind", "result_kind", "target_kind", "provider_kind", "platform", "policy", "route_kind", "route_class", "action", "status", "environment", "native_signin", "web_signin", "comparison", "payload_state", "anchor_state", "remote_outcome", "request_ownership", "request_role", "browser_response", "next_action", "probe_kind", "auth_state", "entry_class", "removal_cause", "expiry_class", "domain_class", "storage_state", "observation_source", "accepted_observation_source"]);
const PROJECTION_ENUMS: Readonly<Record<string, readonly string[]>> = {
  author_first_kind: ["at", "letter", "digit", "space", "format", "other"],
  web_completion_state: ["final_received", "final_observed", "execution_failed", "accepted_terminal_unobserved", "not_observed"],
  prior_native_status: ["completed", "failed", "interrupted"],
  native_completion_state: ["failed", "interrupted", "completed", "final_item_observed", "local_final_committed", "not_observed"],
  delivery_state: ["body_drained", "body_closed_undrained", "supplied_final_committed", "local_final_committed", "not_observed"],
  chat_action_class: ["read", "read_many", "other", "unknown"],
  observation_state: ["probable", "ambiguous"],
  latest_turn: ["managed", "other", "unknown"],
  observation_evidence_class: WEB_OBSERVATION_DIAGNOSTIC_REASONS,
  response_format: ["sse", "json", "other", "missing"],
  provider_reason: ["unusual_activity"],
  input_container_kind: ["array", "string", "absent", "null", "record", "scalar"],
  input_item_kind: ["none", "array", "string", "absent", "null", "record", "scalar"],
  input_type_class: ["absent", "invalid", "unknown", "message", "agent_message", "function_call", "function_call_output", "custom_tool_call", "custom_tool_call_output", "tool_search_call", "tool_search_output", "mcp_tool_call_output", "context_compaction", "compaction", "compaction_summary", "reasoning", "additional_tools"],
  input_role_kind: ["system", "developer", "user", "assistant", "absent", "other"],
  input_body_kind: ["absent", "null", "array", "record", "string", "scalar"],
  input_part_kind: ["absent", "null", "array", "record", "string", "scalar"],
  input_part_type_class: ["absent", "invalid", "unknown", "input_text", "output_text", "text", "input_image", "input_file", "image", "file", "resource", "resource_link", "audio", "input_audio", "encrypted_content"],
  question_relation: ["absent", "call_only", "matched", "item_only"],
  editor_match: ["missing", "exact", "whitespace", "prefix", "different"],
  target_state: ["moved", "missing"],
  editor_mode: ["inline", "dialog"],
  verification_scope: ["immediate_dom_readback", "delete_settled_dom", "reopen_route_absence"],
  prefix_state: ["present", "absent", "unobserved"],
  observation_context: ["rename_readback", "follow_up_reopen", "cleanup_reopen"],
  settle_outcome: ["immediate", "settled_after_wait", "deadline_fallback", "already_prefixed", "aborted_by_input", "unproven"],
  provisional_kind: ["none", "length_over_hint", "source_match", "both"],
  trigger_state: [
    "ready", "route_mismatch", "link_missing", "link_hidden", "link_ambiguous",
    "row_missing", "title_changed", "title_rejected", "menu_open", "dialog_open",
    "trigger_missing", "trigger_hidden", "trigger_ambiguous", "trigger_disabled",
    "trigger_pointer_events_none", "trigger_outside_viewport",
    "trigger_occluded_in_row", "trigger_occluded_external", "trigger_unhittable", "unobserved",
  ],
  skip_reason: [
    "temporary_chat", "turn_not_completed", "transcript_missing", "reused_conversation",
    "conversation_policy_unproven", "archive_error", "observation_error", "provider_unsupported",
    "provider_mismatch", "ownership_not_created", "unresolved_turn", "receipt_missing",
    "not_first_turn", "lease_missing", "lease_not_created_here", "lease_closing",
    "lease_turn_mismatch", "fence_missing", "lease_ambiguous", "already_prefixed",
  ],
};
/** Never copies unclassified text, identifiers or payloads from a raw diagnostic file. */
export function structuralDiagnosticEvent(value: unknown): StructuralDiagnosticEvent | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const row = value as Record<string, unknown>;
  if (typeof row.ts !== "string" || !Number.isFinite(Date.parse(row.ts)) || typeof row.event !== "string" || !row.event.startsWith("chatgpt_tela_") || !SAFE_NAME.test(row.event)
    || typeof row.stage !== "string" || !SAFE_NAME.test(row.stage)) return;
  const safe: Record<string, string | number | boolean> = { ts: new Date(row.ts).toISOString(), event: row.event, stage: row.stage };
  for (const [key, field] of Object.entries(row)) {
    if (["ts", "event", "stage"].includes(key) || !SAFE_NAME.test(key) || FORBIDDEN.test(key)) continue;
    if (key === "estimate_kind") {
      if (field === "conservative_upper_bound") safe[key] = field;
      continue;
    }
    if (key === "retained_stop_kind" || key === "retained_last_kind" || key === "retained_active_kind") {
      if (typeof field === "string" && RETAINED_KINDS.has(field)) safe[key] = field;
      continue;
    }
    if (key === "proof_stage") {
      if (typeof field === "string" && SAFE_PROOF_STAGES.has(field)) safe[key] = field;
      continue;
    }
    if (key === "rendered_payload_state") {
      if (field === "unmounted" || field === "unavailable" || field === "matching" || field === "changed") safe[key] = field;
      continue;
    }
    if (key === "observation_input_state") {
      if (["unchanged", "pending", "changed", "unknown"].includes(String(field))) safe[key] = field as string;
      continue;
    }
    if (key === "source_kind") {
      if (field === "native-visible-prefix" || field === "native-request-prefix") safe[key] = field;
      continue;
    }
    if (key === "close_source") {
      if (field === "request_aborted" || field === "response_closed") safe[key] = field;
      continue;
    }
    if (key === "planner_stage") {
      if (isWebContextPlannerStage(field)) safe[key] = field;
      continue;
    }
    if (key === "planner_substage" || key === "first_planner_substage") {
      if (isWebContextPlannerSubstage(field)) safe[key] = field;
      continue;
    }
    if (key === "error_kind" || key === "first_error_kind") {
      if (typeof field === "string" && SAFE_ERROR_KINDS.has(field)) safe[key] = field;
      continue;
    }
    if (row.stage === "mac_background_registration_failed" && row.event === "chatgpt_tela_service") {
      if (key === "error_domain") {
        if (typeof field === "string" && /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/.test(field)) safe[key] = field;
        continue;
      }
      if (key === "status_before" || key === "status_after") {
        if (typeof field === "string" && ["enabled", "requiresApproval", "notRegistered", "notFound", "unknown"].includes(field)) safe[key] = field;
        continue;
      }
    }
    if (Object.hasOwn(PROJECTION_ENUMS, key)) {
      if (typeof field === "string" && PROJECTION_ENUMS[key]!.includes(field)) safe[key] = field;
      continue;
    }
    if (typeof field === "number" && Number.isSafeInteger(field) && Math.abs(field) <= Number.MAX_SAFE_INTEGER) safe[key] = field;
    else if (typeof field === "boolean") safe[key] = field;
    else if (typeof field === "string" && ((key.endsWith("_fingerprint") && FINGERPRINT.test(field))
      || (key === "effort" && SAFE_EFFORTS.has(field))
      || (STRINGS.has(key) && /^[a-z][a-z0-9_-]{0,63}$/.test(field)))) safe[key] = field;
  }
  return safe as StructuralDiagnosticEvent;
}

export interface DiagnosticWindow { readonly fromMs: number; readonly toMs: number; }
export function readDiagnosticTail(path: string, maxBytes = DIAGNOSTIC_LIMITS.tailBytes, window?: DiagnosticWindow) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 8 * 1024 * 1024) throw new Error("invalid diagnostic read budget");
  if (window && (!Number.isFinite(window.fromMs) || !Number.isFinite(window.toMs) || window.fromMs > window.toMs)) throw new Error("invalid diagnostic window");
  let fd: number | undefined;
  let unavailableReason: "missing" | "access_denied" | "unsafe_source" | "read_failed" = "read_failed";
  try {
    const link = lstatSync(path);
    if (link.isSymbolicLink()) { unavailableReason = "unsafe_source"; throw new Error("unsafe source"); }
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = fstatSync(fd); if (!stat.isFile()) { unavailableReason = "unsafe_source"; throw new Error("unsafe source"); }
    const bytes = Math.min(stat.size, maxBytes); const buffer = Buffer.alloc(bytes);
    let used = 0; while (used < bytes) { const count = readSync(fd, buffer, used, bytes - used, stat.size - bytes + used); if (!count) break; used += count; }
    let text = buffer.subarray(0, used).toString("utf8");
    if (stat.size > bytes) { const newline = text.indexOf("\n"); text = newline < 0 ? "" : text.slice(newline + 1); }
    const events: StructuralDiagnosticEvent[] = [];
    let invalidTimestampRows = 0, malformedRows = 0, oversizedRows = 0, outsideWindowRows = 0;
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      if (line.length > 8192) { oversizedRows++; continue; }
      try { const raw = JSON.parse(line); if (raw && typeof raw === "object" && (!raw.ts || !Number.isFinite(Date.parse(raw.ts)))) invalidTimestampRows++;
        const event = structuralDiagnosticEvent(raw);
        if (event) {
          const at = Date.parse(event.ts);
          if (window && (at < window.fromMs || at > window.toMs)) outsideWindowRows++;
          else events.push(event);
        }
      } catch { malformedRows++; }
    }
    return { state: "read" as const, invalidTimestampRows, malformedRows, oversizedRows, outsideWindowRows,
      windowSelected: Boolean(window), bytesRead: used, fileBytes: stat.size, truncated: stat.size > bytes,
      events, eventLimitReached: false };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const reason = code === "ENOENT" ? "missing" : code === "EACCES" || code === "EPERM" ? "access_denied" : unavailableReason;
    return { state: "unavailable" as const, reason, invalidTimestampRows: 0, malformedRows: 0, oversizedRows: 0,
    outsideWindowRows: 0, windowSelected: Boolean(window), bytesRead: 0, fileBytes: 0, truncated: false, events: [] as StructuralDiagnosticEvent[], eventLimitReached: false }; }
  finally { if (fd !== undefined) closeSync(fd); }
}

export function readDiagnosticSources(paths: readonly string[], window?: DiagnosticWindow, incidentRoots: readonly string[] = []) {
  const selected = [...new Set(paths)];
  let remaining = DIAGNOSTIC_LIMITS.scanBytes;
  const sources = selected.map((path, index) => {
    if (!remaining) return { index, coverage: { state: "not_scanned" as const, reason: "aggregate_byte_budget", bytesRead: 0, fileBytes: 0, truncated: false, windowSelected: Boolean(window), invalidTimestampRows: 0, malformedRows: 0, oversizedRows: 0, outsideWindowRows: 0, eventLimitReached: false }, events: [] as StructuralDiagnosticEvent[] };
    const { events, ...coverage } = readDiagnosticTail(path, Math.min(remaining, DIAGNOSTIC_LIMITS.tailBytes), window);
    remaining -= coverage.bytesRead;
    return { index, coverage, events };
  });
  // Canonical incidents outlive rotated logs. Reuse their structural timelines
  // under the same window, origin filtering and deduplication as log evidence.
  const archived: StructuralDiagnosticEvent[] = [];
  let incidentsRead = 0, incidentsUnavailable = 0;
  for (const root of new Set(incidentRoots)) {
    try {
      for (const item of listDiagnosticIncidents(root, true)) {
        try {
          const record = readDiagnosticIncident(root, item.ref) as { timeline?: unknown };
          if (!Array.isArray(record.timeline)) { incidentsUnavailable++; continue; }
          incidentsRead++;
          for (const row of record.timeline) {
            const event = structuralDiagnosticEvent(row);
            if (event && (!window || Date.parse(event.ts) >= window.fromMs && Date.parse(event.ts) <= window.toMs)) archived.push(event);
          }
        } catch { incidentsUnavailable++; }
      }
    } catch { incidentsUnavailable++; }
  }
  const excluded = new Set<string>();
  for (const parent of new Set(selected.map(path=>dirname(path)))) {
    try {
      const path=join(parent,"diagnostics","test-origins.json");const stat=lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size>8192) continue;
      const annotation=JSON.parse(readFileSync(path,"utf8"));
      if(!isTelaDiagnosticOwner(annotation.owner) || !Array.isArray(annotation.instances) || (!Number.isFinite(annotation.expiresAt) || annotation.expiresAt<Date.now() || annotation.expiresAt>Date.now()+30*86400000))continue;
      for(const instance of annotation.instances.slice(0,32))if(typeof instance==="string" && FINGERPRINT.test(instance))excluded.add(instance);
    } catch { /* Missing annotation is not an origin claim. */ }
  }
  const seen = new Set<string>();
  let excludedTestEvents=0;
  const events = [...sources.flatMap(source => source.events), ...archived].sort((a,b) => a.ts.localeCompare(b.ts)).filter(event => {
    if(event.environment==="test" || excluded.has(String(event.instance_fingerprint))) { excludedTestEvents++;return false; }
    const key = JSON.stringify(Object.entries(event).sort(([a], [b]) => a.localeCompare(b)));
    if (seen.has(key)) return false; seen.add(key); return true;
  });
  const coverage = sources.map(({ index, coverage }) => ({ source: index, ...coverage }));
  return { events, excludedTestEvents, coverage, incidentsRead, incidentsUnavailable,
    archivedEvents: archived.length, sourceLimitReached: false, byteLimitReached: coverage.some(source => source.truncated || source.state === "not_scanned") };
}

export const HOST_SYMPTOMS = ["stream-failure", "connection-interrupted", "response-stalled", "additional-review", "response-recovered", "approval-stalled", "tool-review-blocked", "missing-models", "startup-stalled", "ui-anomaly", "unknown"] as const;
export const HOST_REPORT_ORIGINS = ["user-observation", "worker-report", "host-error"] as const;
export type HostReportOrigin = typeof HOST_REPORT_ORIGINS[number];
export type HostSymptom = typeof HOST_SYMPTOMS[number];
export function analyzeDiagnosticEvents(input: { events: readonly StructuralDiagnosticEvent[]; atMs: number; minutes?: number; operationFingerprint?: string; symptom?: HostSymptom; reportOrigin?: HostReportOrigin; recoveredAtMs?: number; outputStartedAtMs?: number }) {
  const minutes = input.minutes ?? 5;
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 120 || !Number.isFinite(input.atMs)) throw new Error("invalid incident window");
  if (input.operationFingerprint !== undefined && !FINGERPRINT.test(input.operationFingerprint)) throw new Error("invalid operation fingerprint");
  if (input.symptom !== undefined && !(HOST_SYMPTOMS as readonly string[]).includes(input.symptom)) throw new Error("invalid host symptom");
  if (input.reportOrigin !== undefined && !(HOST_REPORT_ORIGINS as readonly string[]).includes(input.reportOrigin)) throw new Error("invalid host report origin");
  for (const time of [input.recoveredAtMs, input.outputStartedAtMs]) if (time !== undefined && (!Number.isFinite(time) || time < input.atMs)) throw new Error("invalid reported recovery/output time");
  const nearby = input.events.filter(event => Math.abs(Date.parse(event.ts) - input.atMs) <= minutes * 60000);
  const keys = ["operation_fingerprint", "request_fingerprint", "parent_fingerprint", "turn_fingerprint"] as const;
  const correlated = new Set(input.operationFingerprint ? [input.operationFingerprint] : []);
  // Expand transport parent/child links without merging every request in one conversation.
  for (let pass = 0; pass < 4 && input.operationFingerprint; pass++) {
    for (const row of nearby) if (keys.some(key => correlated.has(String(row[key])))) {
      for (const key of keys) if (typeof row[key] === "string") correlated.add(row[key]);
    }
  }
  const target = input.operationFingerprint ? nearby.filter(event => keys.some(key => correlated.has(String(event[key])))
    || event.scope_fingerprint === input.operationFingerprint) : nearby;
  const before = target.filter(event => Date.parse(event.ts) <= input.atMs);
  const after = target.filter(event => Date.parse(event.ts) > input.atMs);
  const stages: Record<string, number> = {}; for (const event of target) stages[event.stage] = (stages[event.stage] ?? 0) + 1;
  const transport = target.filter(event => /http_|transport_|cancel|abort/.test(event.stage));
  const process = target.filter(event => /process_/.test(event.stage));
  const latestProcess = process.filter(event => Date.parse(event.ts) <= input.atMs).at(-1);
  const targetScopes = new Set(target.map(event => event.scope_fingerprint).filter(Boolean));
  const otherScopes = new Set(nearby.filter(event => input.operationFingerprint && event.scope_fingerprint && !targetScopes.has(event.scope_fingerprint)).map(event => event.scope_fingerprint));
  const lastBefore = before.at(-1); const firstAfter = after[0];
  const quietMs = lastBefore ? Math.max(0, input.atMs - Date.parse(lastBefore.ts)) : undefined;
  const failures = target.filter(event => /(?:failed|error|timeout|crashed|unresponsive|rejected|anomaly)$/.test(event.stage));
  const completed = target.filter(event => /(?:complete|completed|settled|finished)$/.test(event.stage));
  const observedOtherProgress = Boolean(input.operationFingerprint && quietMs !== undefined && quietMs >= 60000 && nearby.some(event => event.scope_fingerprint && !targetScopes.has(event.scope_fingerprint) && Date.parse(event.ts) >= Date.parse(lastBefore!.ts) && /(?:complete|completed|finished)$/.test(event.stage)));
  const instances = [...new Set(nearby.map(event => event.instance_fingerprint).filter(Boolean))];
  const categories: Record<string,number> = {};
  for (const row of target) {
    const category = /approval/.test(row.stage) ? "approval" : /compact|checkpoint|context_|projection|epoch/.test(row.stage) ? "context"
      : /model|catalog|inventory/.test(row.stage) ? "catalog" : /process_/.test(row.stage) ? "process"
      : /http_|transport|abort|cancel/.test(row.stage) ? "transport" : /renderer|navigation|browser_/.test(row.stage) ? "browser"
      : /startup|launch|ready|connect|profile|supervis/.test(row.stage) ? "lifecycle" : "turn";
    categories[category]=(categories[category]??0)+1;
  }
  const activeTools = new Set<string>(); const activeProcesses = new Set<string>();
  for (const row of before) {
    const toolKey=[row.request_fingerprint,row.rpc_fingerprint,row.tool_fingerprint].join(":");
    if(row.stage==="tool_started")activeTools.add(toolKey);if(row.stage==="tool_settled")activeTools.delete(toolKey);
    const processKey=String(row.operation_fingerprint??"");
    if(row.stage==="process_started")activeProcesses.add(processKey);
    if(["process_settled","process_spawn_failed"].includes(row.stage))activeProcesses.delete(processKey);
  }
  return {
    schemaVersion: 1, privacy: "structural-only", mutating: false, observedAt: new Date(input.atMs).toISOString(),
    hostReported: { symptom: input.symptom ?? "unknown", origin: input.reportOrigin ?? "unspecified", originProven: false,
      ...(input.recoveredAtMs !== undefined ? { recoveredAt: new Date(input.recoveredAtMs).toISOString() } : {}), ...(input.outputStartedAtMs !== undefined ? { outputStartedAt: new Date(input.outputStartedAtMs).toISOString() } : {}) },
    windowMinutes: minutes, selectedOperation: input.operationFingerprint ?? null,
    status: target.length ? "observed" : "not-observed", eventCounts: stages, categories,
    boundaries: { failures: failures.length, localCompletions: completed.length, transportEvents: transport.length,
      toolEvidence: {
        correlationSelected: input.operationFingerprint !== undefined,
        approvalDispatches: before.filter(row => row.stage === "approval_wait_transition" && row.phase === "dispatch_sent").length,
        approvalInputReceipts: before.filter(row => row.stage === "approval_wait_transition" && row.phase === "input_received").length,
        approvalCardsCleared: before.filter(row => row.stage === "approval_wait_transition" && row.phase === "card_cleared").length,
        nativeQueued: before.filter(row => row.stage === "native_tool_queued").length,
        nativeDelivered: before.filter(row => row.stage === "native_tool_delivery_committed").length,
        nativeResults: before.filter(row => ["native_tool_result_received", "native_tool_result_error"].includes(row.stage)).length,
        reportedErrors: before.filter(row => ["native_tool_result_error", "tool_error", "tool_failed"].includes(row.stage)).length,
        incompleteInspections: before.filter(row => row.inspection_complete === false).length,
        preDispatchCoverage: "external-host-unobservable",
        originProven: false, executionProven: false,
      },
      activeToolsAtReport: activeTools.size, activeProcessesAtReport: activeProcesses.size,
      processEvidence: latestProcess ? { stage: latestProcess.stage, at: latestProcess.ts } : null,
      lastLocalBeforeReport: lastBefore?.ts ?? null, firstLocalAfterReport: firstAfter?.ts ?? null,
      quietBeforeReportMs: quietMs ?? null, otherScopeCount: otherScopes.size,
      localSilenceWhileOthersProgress: observedOtherProgress, instanceCount: instances.length,
      hostContinuation: input.outputStartedAtMs !== undefined ? "host-reported" : "unverified" },
    timeline: target.slice(-DIAGNOSTIC_LIMITS.timeline), nearbyAnomalies: failures.slice(-16),
    gaps: ["Local response delivery is not proof of host display or model continuation.", "Scope/profile fingerprints are correlation signals, not authenticated account identities.", "Missing, rotated or unreadable evidence is not evidence of success.", "External host rejection before Tela ingress has no local tool receipt; a host report does not prove its internal cause.", "Server-side reasoning and exact Web quota/token accounting are not observable."],
  };
}

const OWNER = PRODUCT_IDENTIFIERS.diagnosticOwner;
export function isTelaDiagnosticOwner(value: unknown): boolean {
  return value === OWNER;
}
const INCIDENT_NAME = /^incident_[0-9a-f-]{36}\.json$/;
const ARTIFACT_NAME = /^artifact_[0-9a-f-]{36}\.(?:html|jpg|json|meta\.json)$/;
export function ensureSafeDiagnosticDirectory(path: string): void {
  try { if (!lstatSync(path).isDirectory() || lstatSync(path).isSymbolicLink()) throw new Error("unsafe diagnostics directory"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; mkdirSync(path, { recursive: true, mode: 0o700 }); }
}
export function writeAtomicDiagnosticJson(path: string, value: unknown): void {
  const temporary = `${path}.tmp-${randomUUID()}`;
  try { writeFileSync(temporary, JSON.stringify(value, null, 2)+"\n", { flag: "wx", mode: 0o600 }); renameSync(temporary, path); }
  finally { try { rmSync(temporary, { force: true }); } catch { /* Best effort owned temporary only. */ } }
}
export function ensureOwnedDiagnosticRoot(root: string): void {
  directory(root);
  const marker = join(root, "ownership.json");
  try { if (lstatSync(marker).isSymbolicLink() || !isTelaDiagnosticOwner(JSON.parse(readFileSync(marker, "utf8")).owner)) throw new Error("diagnostics ownership mismatch"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; writeFileSync(marker, JSON.stringify({ owner: OWNER, schemaVersion: 1 })+"\n", { flag: "wx", mode: 0o600 }); }
  directory(join(root, "incidents")); directory(join(root, "private"));
  const guide = join(root, "START-HERE.md");
  const guideText = `# Tela diagnostics\n\nFirst run \`tela diagnostics list\`. Canonical incidents live in incidents/; INDEX.json is a rebuildable discovery index. Use \`diagnostics inspect --ref <incident>\` before raw events. \`diagnostics record --at <ISO-time> --symptom <kind>\` captures a bounded cross-service timeline. Private HTML/screenshots require explicit \`diagnostics capture --minutes 15\` or \`--mode until-disabled\`; stop with \`--minutes 0\`. Private capture stays local, retains at most 7 days/64 MiB with no file-count limit, and must never be uploaded, returned through model tools or committed. Absence of evidence is not success. No background sampler runs.\n`;
  if (!readdirSync(root).includes("START-HERE.md")) writeFileSync(guide, guideText, { flag: "wx", mode: 0o600 });
  else if (lstatSync(guide).isFile() && !lstatSync(guide).isSymbolicLink()) {
    const previous = readFileSync(guide, "utf8");
    const updated = previous.replace("7 days/64 MiB/256 files", "7 days/64 MiB with no file-count limit");
    if (updated !== previous) writeFileSync(guide, updated, { mode: 0o600 });
  }
}
const directory = ensureSafeDiagnosticDirectory;
const atomic = writeAtomicDiagnosticJson;
const ownedRoot = ensureOwnedDiagnosticRoot;
function files(root: string, type: "incidents" | "private") {
  const path = join(root, type); if (!lstatSync(path).isDirectory() || lstatSync(path).isSymbolicLink()) throw new Error("unsafe diagnostics directory");
  const pattern = type === "incidents" ? INCIDENT_NAME : ARTIFACT_NAME;
  const proofs = new Map<string, Record<string, any> | null>();
  return readdirSync(path).filter(name => pattern.test(name)).flatMap(name => {
    try {
      const stat = lstatSync(join(path,name)); if (!stat.isFile() || stat.isSymbolicLink()) return [];
      const proofName = type === "incidents" ? name : name.replace(/\.(?:meta\.json|html|jpg|json)$/, ".meta.json");
      let proof: Record<string, any> | null = proofs.get(proofName) ?? null;
      if (!proofs.has(proofName)) {
        const proofPath = join(path, proofName); const proofStat = lstatSync(proofPath);
        if (!proofStat.isFile() || proofStat.isSymbolicLink() || proofStat.size > (type === "incidents" ? 128*1024 : 4096)) {
          proofs.set(proofName, null); return [];
        }
        const parsed = JSON.parse(readFileSync(proofPath,"utf8"));
        proof = isTelaDiagnosticOwner(parsed.owner) ? parsed : null;
        proofs.set(proofName, proof);
      }
      if (!proof) return [];
      return [{ name, bytes: stat.size, time: stat.mtimeMs, proof }];
    } catch { return []; }
  }).sort((a,b) => b.time - a.time);
}
function prune(root: string, type: "incidents" | "private", now = Date.now(), entries = files(root, type)) {
  let bytes = 0;
  const kept = new Set<string>();
  const maxBytes = type === "incidents" ? DIAGNOSTIC_LIMITS.incidentBytes : DIAGNOSTIC_LIMITS.privateBytes;
  const age = type === "incidents" ? DIAGNOSTIC_LIMITS.incidentAgeMs : DIAGNOSTIC_LIMITS.privateAgeMs;
  const groups = new Map<string, ReturnType<typeof files>>();
  for (const item of entries) {
    // Keep each artifact and its metadata atomic. One long operation must not
    // exceed the whole budget and erase even its newest failure evidence.
    const key = type === "private" ? item.name.slice(0,45) : item.name;
    const group = groups.get(key) ?? []; group.push(item); groups.set(key,group);
  }
  // Tool request/result JSON can churn many times during one browser turn. Keep
  // scarce renderer evidence ahead of that traffic, within the same age/size cap.
  const retained = [...groups.values()].sort((a, b) => {
    const priority = (group: typeof a) => group.some(item => item.proof.evidenceClass === "failure") ? 2
      : group.some(item => /\.(?:html|jpg)$/.test(item.name)) ? 1 : 0;
    return priority(b) - priority(a);
  });
  for (const group of retained) {
    const groupBytes = group.reduce((sum,item) => sum+item.bytes,0);
    if (now-Math.min(...group.map(item=>item.time)) > age || bytes+groupBytes > maxBytes || (type === "incidents" && kept.size >= DIAGNOSTIC_LIMITS.incidentCount)) {
      for (const item of group) rmSync(join(root,type,item.name), { force: true });
    } else { bytes += groupBytes; for (const item of group) kept.add(item.name); }
  }
  return kept;
}
export function listDiagnosticIncidents(root: string, readOnly = false) {
  if (readOnly) {
    try {
      if (!lstatSync(root).isDirectory() || lstatSync(root).isSymbolicLink()
        || !isTelaDiagnosticOwner(JSON.parse(readFileSync(join(root, "ownership.json"), "utf8")).owner)) return [];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  } else ownedRoot(resolve(root));
  const incidents = files(root,"incidents");
  const kept = readOnly ? new Set(incidents.map(item => item.name)) : prune(root,"incidents", Date.now(), incidents);
  const privateEntries = files(root,"private");
  const retainedPrivate = readOnly ? undefined : prune(root,"private",Date.now(),privateEntries);
  const currentPrivate = retainedPrivate ? privateEntries.filter(item => retainedPrivate.has(item.name)) : privateEntries;
  const available = availablePrivateInventory(currentPrivate);
  const records = incidents.filter(item => kept.has(item.name)).flatMap(item => {
    if (item.bytes > 128 * 1024) return [];
    try { const record = item.proof;
      return isTelaDiagnosticOwner(record.owner) && record.schemaVersion === 1 ? [{ ref: item.name.replace(/\.json$/,""), recordedAt: record.recordedAt, observedAt: record.observedAt, stage: record.stage, symptom: record.hostReported?.symptom ?? "unknown", privateArtifactCount: record.privateArtifactCount ?? 0, availablePrivateArtifactCount: availablePrivateArtifacts(root, record.privateArtifacts, available).length, occurrences: record.occurrences ?? 1, firstObservedAt: record.firstObservedAt ?? record.observedAt }] : [];
    } catch { return []; }
  });
  if (!readOnly) atomic(join(root,"INDEX.json"), { owner: OWNER, schemaVersion: 1, generatedAt: new Date().toISOString(), entryPoint: "START-HERE.md", retention: DIAGNOSTIC_LIMITS, incidents: records });
  return records;
}
type PrivateArtifactReference = { ref: string; kind: "html" | "jpg" | "json"; bytes: number; privacy: "private" };
/** Reuse the existing retention scan's validated owned entries for INDEX availability. */
function availablePrivateInventory(entries: ReturnType<typeof files>): Map<string, PrivateArtifactReference> {
  const byName = new Map(entries.map(item => [item.name, item]));
  const available = new Map<string, PrivateArtifactReference>();
  for (const item of entries) {
    if (!item.name.endsWith(".meta.json")) continue;
    const ref = item.name.slice(0, -".meta.json".length), metadata = item.proof;
    if (!["html", "jpg", "json"].includes(metadata.kind)
      || !Number.isSafeInteger(metadata.bytes) || metadata.bytes < 0
      || metadata.bytes > DIAGNOSTIC_LIMITS.privateFileBytes || metadata.privacy !== "private") continue;
    if (byName.get(ref+"."+metadata.kind)?.bytes !== metadata.bytes) continue;
    available.set(ref, { ref, kind: metadata.kind, bytes: metadata.bytes, privacy: "private" });
  }
  return available;
}
/** Availability describes the current owned payload/metadata pair, not an old capture receipt. */
function availablePrivateArtifacts(root: string, references: unknown, inventory?: ReadonlyMap<string, PrivateArtifactReference>): PrivateArtifactReference[] {
  if (!Array.isArray(references)) return [];
  return references.filter((item): item is { ref: string; kind: "html" | "jpg" | "json"; bytes: number; privacy: "private" } => {
    if (!item || typeof item !== "object" || !/^artifact_[0-9a-f-]{36}$/.test(item.ref)
      || !["html", "jpg", "json"].includes(item.kind) || !Number.isSafeInteger(item.bytes)
      || item.bytes < 0 || item.bytes > DIAGNOSTIC_LIMITS.privateFileBytes || item.privacy !== "private") return false;
    if (inventory) {
      const present = inventory.get(item.ref);
      return present?.kind === item.kind && present?.bytes === item.bytes;
    }
    try {
      const path = join(root, "private", item.ref + "." + item.kind);
      const metaPath = join(root, "private", item.ref + ".meta.json");
      const payload = lstatSync(path), meta = lstatSync(metaPath);
      if (!payload.isFile() || payload.isSymbolicLink() || payload.size !== item.bytes
        || !meta.isFile() || meta.isSymbolicLink() || meta.size > 4096) return false;
      const proof = JSON.parse(readFileSync(metaPath, "utf8"));
      return isTelaDiagnosticOwner(proof.owner) && proof.kind === item.kind && proof.bytes === item.bytes;
    } catch { return false; }
  });
}
interface AutomaticDiagnosticIncident {
  readonly stage: string;
  readonly observedAt: string;
  readonly timeline: readonly StructuralDiagnosticEvent[];
  readonly occurrences?: number;
  readonly firstObservedAt?: string;
  readonly failure?: StructuralDiagnosticEvent;
  /** Exact IDs returned to this producer by the private artifact writer. */
  readonly capturedArtifactRefs?: readonly string[];
}

/** Repeated automatic failures share a structural signature, never a raw message or request ID.
 * Scope/operation ownership keeps distinct tasks separate. Manual reports remain immutable snapshots.
 */
export function diagnosticFailureIncidentRef(failure: StructuralDiagnosticEvent): string {
  const keys = ["event", "stage", "reason_class", "failure_class", "failure_stage", "phase", "proof_stage", "service", "route_kind", "kind", "status"];
  const owner = failure.scope_fingerprint ?? failure.operation_fingerprint ?? failure.profile_fingerprint ?? failure.instance_fingerprint;
  const signature = JSON.stringify([owner, ...keys.map(key => failure[key] ?? null)]);
  const hex = createHash("sha256").update(signature).digest("hex").slice(0,32);
  return `incident_${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
}

export function writeDiagnosticIncident(root: string, data: ReturnType<typeof analyzeDiagnosticEvents> | AutomaticDiagnosticIncident) {
  ownedRoot(root);
  const failure = "failure" in data ? data.failure : undefined;
  const ref = failure ? diagnosticFailureIncidentRef(failure) : `incident_${randomUUID()}`;
  const path = join(root,"incidents",`${ref}.json`);
  const previous = failure && (() => {
    try {
      const previousPath = join(root,"incidents",ref+".json"), stat = lstatSync(previousPath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 128*1024) throw new Error("unsafe incident");
      const record = JSON.parse(readFileSync(previousPath,"utf8"));
      if (!isTelaDiagnosticOwner(record.owner)) throw new Error("incident ownership mismatch");
      return record as Record<string,any>;
    }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  })();
  const previousRefs = (previous?.privateArtifacts ?? []) as PrivateArtifactReference[];
  const directRefs = "capturedArtifactRefs" in data ? data.capturedArtifactRefs ?? [] : [];
  const historical = new Map<string, PrivateArtifactReference>();
  for (const item of previousRefs) {
    if (!item || typeof item.ref !== "string" || !/^artifact_[0-9a-f-]{36}$/.test(item.ref)
      || !["html", "jpg", "json"].includes(item.kind) || !Number.isSafeInteger(item.bytes)
      || item.bytes < 0 || item.bytes > DIAGNOSTIC_LIMITS.privateFileBytes || item.privacy !== "private") continue;
    historical.set(item.ref,item);
  }
  for (const ref of directRefs) {
    if (typeof ref !== "string" || !/^artifact_[0-9a-f-]{36}$/.test(ref)) continue;
    try {
      const metadataPath = join(root,"private",ref+".meta.json");
      const metadataStat = lstatSync(metadataPath);
      if (!metadataStat.isFile() || metadataStat.isSymbolicLink() || metadataStat.size > 4096) continue;
      const metadata = JSON.parse(readFileSync(metadataPath,"utf8"));
      if (!isTelaDiagnosticOwner(metadata.owner) || metadata.privacy !== "private"
        || !["html","jpg","json"].includes(metadata.kind)
        || !Number.isSafeInteger(metadata.bytes) || metadata.bytes < 0
        || metadata.bytes > DIAGNOSTIC_LIMITS.privateFileBytes) continue;
      const item: PrivateArtifactReference = { ref, kind: metadata.kind, bytes: metadata.bytes, privacy: "private" };
      if (availablePrivateArtifacts(root,[item]).length) historical.set(ref,item);
    } catch { /* Producer may have lost its artifact to normal retention. */ }
  }
  const artifacts = [...historical.values()];
  const firstObservedAt = previous?.firstObservedAt ?? previous?.observedAt ?? ("firstObservedAt" in data ? data.firstObservedAt : undefined) ?? data.observedAt;
  const occurrences = Math.min(Number.MAX_SAFE_INTEGER, Number(previous?.occurrences ?? 0) + ("occurrences" in data ? data.occurrences ?? 1 : 1));
  const firstTimeline: StructuralDiagnosticEvent[] = failure
    ? (previous?.firstTimeline ?? previous?.timeline ?? data.timeline).slice(0,32) : [];
  const { capturedArtifactRefs: _capturedArtifactRefs, ...incidentData } = data as typeof data & { capturedArtifactRefs?: readonly string[] };
  const record = { ...incidentData, timeline: data.timeline.slice(-DIAGNOSTIC_LIMITS.timeline),
    ...(failure ? { firstTimeline, firstObservedAt, occurrences } : {}),
    owner: OWNER, schemaVersion: 1, ref, recordedAt: new Date().toISOString(),
    privateArtifactCount: artifacts.length, privateArtifacts: artifacts };
  while (Buffer.byteLength(JSON.stringify(record)) > 120 * 1024 && record.timeline.length) record.timeline.shift();
  if (Buffer.byteLength(JSON.stringify(record)) > 128 * 1024) throw new Error("incident exceeds budget");
  atomic(path, record);
  scheduleIncidentMaintenance(root);
  return ref;
}
export function readDiagnosticIncident(root: string, ref: string): unknown {
  if (!INCIDENT_NAME.test(`${ref}.json`)) throw new Error("invalid incident reference");
  const path = join(root,"incidents",`${ref}.json`);
  const stat = lstatSync(path); if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 128*1024) throw new Error("unsafe incident");
  const record = JSON.parse(readFileSync(path,"utf8")); if (!isTelaDiagnosticOwner(record.owner)) throw new Error("incident ownership mismatch");
  const available = availablePrivateArtifacts(root, record.privateArtifacts);
  return { ...record, availablePrivateArtifactCount: available.length, availablePrivateArtifacts: available };
}
export function setPrivateDiagnosticCapture(root: string, duration: number | "until-disabled") {
  if (duration !== "until-disabled" && (!Number.isInteger(duration) || duration < 0 || duration > 60)) throw new Error("capture minutes must be 0..60");
  const mode = duration === "until-disabled" ? duration : duration > 0 ? "timed" : "off";
  ownedRoot(root); atomic(join(root,"capture-policy.json"), { owner: OWNER, mode,
    enabledUntil: typeof duration === "number" && duration > 0 ? Date.now()+duration*60000 : 0 });
  return { enabled: mode !== "off", mode, minutes: typeof duration === "number" ? duration : null,
    privacy: "private-local-only", stop: "diagnostics capture --minutes 0",
    retention: { days: DIAGNOSTIC_LIMITS.privateAgeMs / 86400000, bytes: DIAGNOSTIC_LIMITS.privateBytes },
    next: mode === "until-disabled" ? "Capture remains enabled until explicitly disabled; retention stays bounded. No background sampler runs."
      : "Capture expires without a timer or restart. No background sampler runs." };
}
/** Read-only consumer view of the existing capture-policy.json; never creates a policy. */
export function privateDiagnosticCaptureStatus(root: string): {
  readonly enabled: boolean; readonly mode: "off" | "timed" | "until-disabled"; readonly minutesRemaining: number | null;
} {
  const off = { enabled: false, mode: "off", minutesRemaining: null } as const;
  try {
    const path = join(root,"capture-policy.json"), stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024) return off;
    const record = JSON.parse(readFileSync(path,"utf8"));
    if (!isTelaDiagnosticOwner(record.owner)) return off;
    if (record.mode === "until-disabled") return record.enabledUntil === 0
      ? { enabled: true, mode: "until-disabled", minutesRemaining: null } : off;
    if (record.mode !== undefined && record.mode !== "timed") return off;
    const remaining = record.enabledUntil - Date.now();
    if (!Number.isFinite(remaining) || remaining <= 0 || remaining > 60 * 60000) return off;
    return { enabled: true, mode: "timed", minutesRemaining: Math.ceil(remaining / 60000) };
  } catch { return off; }
}
export function privateDiagnosticCaptureEnabled(root: string): boolean {
  return privateDiagnosticCaptureStatus(root).enabled;
}
export function writePrivateDiagnosticArtifact(root: string, input: { kind: "html" | "jpg" | "json"; bytes: Uint8Array; operationFingerprint: string; captureScope?: "document" | "latest_turn_shell"; evidenceClass?: "failure" | "trace" }) {
  if (!privateDiagnosticCaptureEnabled(root) || !FINGERPRINT.test(input.operationFingerprint)) return;
  if (!["html","jpg","json"].includes(input.kind)) throw new Error("invalid artifact kind");
  if (input.bytes.byteLength > DIAGNOSTIC_LIMITS.privateFileBytes) throw new Error("private artifact exceeds budget");
  ownedRoot(root); const ref=`artifact_${randomUUID()}`;
  writeFileSync(join(root,"private",`${ref}.${input.kind}`),input.bytes,{flag:"wx",mode:0o600});
  atomic(join(root,"private",`${ref}.meta.json`), { owner:OWNER, privacy:"private", operationFingerprint:input.operationFingerprint, kind:input.kind, bytes:input.bytes.byteLength, ...(input.captureScope ? { captureScope: input.captureScope } : {}), ...(input.evidenceClass ? { evidenceClass: input.evidenceClass } : {}) });
  return prune(root,"private").has(`${ref}.${input.kind}`) ? ref : undefined;
}
