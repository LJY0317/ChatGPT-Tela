import { randomUUID } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { CliRefusalError } from "./cli-refusal-error";
import { redactSensitiveText } from "./diagnostic-private";
import {
  ensureOwnedDiagnosticRoot,
  ensureSafeDiagnosticDirectory,
  isTelaDiagnosticOwner,
  readDiagnosticIncident,
  writeAtomicDiagnosticJson,
} from "./diagnostic-store";
import { PRODUCT_IDENTIFIERS } from "./product-identity";

const OWNER = PRODUCT_IDENTIFIERS.diagnosticOwner;
const BUG_REF_PATTERN = /^bug_[0-9a-f-]{36}$/;
const BUG_FILE_PATTERN = /^bug_[0-9a-f-]{36}\.json$/;
const INCIDENT_REF_PATTERN = /^incident_[0-9a-f-]{36}$/;

export const BUG_REPORT_LIMITS = Object.freeze({
  bodyBytes: 256 * 1024,
  fileBytes: 384 * 1024,
  maxCount: 200,
  totalBytes: 32 * 1024 * 1024,
  openAgeMs: 90 * 86400000,
  resolvedAgeMs: 30 * 86400000,
  titleChars: 240,
  noteChars: 2000,
});

export type BugReportStatus = "open" | "resolved";

export interface BugReportEnvironment {
  readonly productVersion: string;
  readonly edition: "full" | "chat" | "source";
  readonly platform: string;
  readonly arch: string;
  readonly osRelease: string;
}

export interface LinkedDiagnosticIncident {
  readonly ref: string;
  readonly found: boolean;
  readonly stage?: string | null;
  readonly symptom?: string;
  readonly observedAt?: string | null;
  readonly occurrences?: number;
}

export interface BugReportRecord {
  readonly owner: string;
  readonly schemaVersion: 1;
  readonly privacy: "private-local-only";
  readonly ref: string;
  readonly status: BugReportStatus;
  readonly createdAt: string;
  readonly resolvedAt?: string;
  readonly note?: string;
  readonly title: string;
  readonly body: string;
  readonly environment: BugReportEnvironment;
  readonly linkedDiagnosticRefs: readonly LinkedDiagnosticIncident[];
  readonly redactedCount: number;
}

export interface BugReportSummary {
  readonly ref: string;
  readonly status: BugReportStatus;
  readonly createdAt: string;
  readonly resolvedAt?: string;
  readonly title: string;
  readonly linkedDiagnosticRefCount: number;
}

export interface CreateBugReportInput {
  readonly title: string;
  readonly body: string;
  readonly environment: BugReportEnvironment;
  readonly refs?: readonly string[];
  readonly now?: number;
}

export interface CreateBugReportResult {
  readonly ref: string;
  readonly status: "open";
  readonly createdAt: string;
  readonly linkedDiagnosticRefs: readonly LinkedDiagnosticIncident[];
  readonly redactedCount: number;
}

function reportsDir(root: string): string {
  const resolved = resolve(root);
  ensureOwnedDiagnosticRoot(resolved);
  const dir = join(resolved, "reports");
  ensureSafeDiagnosticDirectory(dir);
  return dir;
}

function validateSafeOwnership(root: string): string | undefined {
  const resolved = resolve(root);
  try {
    const rootStat = lstatSync(resolved);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error("unsafe diagnostics directory");
    const marker = join(resolved, "ownership.json");
    const markerStat = lstatSync(marker);
    if (!markerStat.isFile() || markerStat.isSymbolicLink()) throw new Error("diagnostics ownership mismatch");
    const parsed = JSON.parse(readFileSync(marker, "utf8"));
    if (!isTelaDiagnosticOwner(parsed.owner)) throw new Error("diagnostics ownership mismatch");
    const dir = join(resolved, "reports");
    const dirStat = lstatSync(dir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) throw new Error("unsafe diagnostics directory");
    return dir;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

interface LoadedBugEntry {
  readonly name: string;
  readonly path: string;
  readonly bytes: number;
  readonly mtimeMs: number;
  readonly record: BugReportRecord;
}

function loadBugEntries(dir: string): LoadedBugEntry[] {
  const dirStat = lstatSync(dir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) throw new Error("unsafe diagnostics directory");
  const entries: LoadedBugEntry[] = [];
  for (const name of readdirSync(dir)) {
    if (!BUG_FILE_PATTERN.test(name)) continue;
    const path = join(dir, name);
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > BUG_REPORT_LIMITS.fileBytes) continue;
      const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<BugReportRecord>;
      if (
        !isTelaDiagnosticOwner(parsed.owner)
        || parsed.schemaVersion !== 1
        || typeof parsed.ref !== "string"
        || `${parsed.ref}.json` !== name
        || (parsed.status !== "open" && parsed.status !== "resolved")
        || typeof parsed.createdAt !== "string"
        || typeof parsed.title !== "string"
        || typeof parsed.body !== "string"
      ) continue;
      entries.push({ name, path, bytes: stat.size, mtimeMs: stat.mtimeMs, record: parsed as BugReportRecord });
    } catch {
      continue;
    }
  }
  return entries;
}

function entryTimestamp(entry: LoadedBugEntry, field: "createdAt" | "resolvedAt"): number {
  const raw = entry.record[field] ?? entry.record.createdAt;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : entry.mtimeMs;
}

/** Event-driven retention: expired first, then oldest resolved, then oldest open. */
export function pruneBugReports(root: string, now = Date.now()): LoadedBugEntry[] {
  const dir = validateSafeOwnership(root);
  if (!dir) return [];
  const entries = loadBugEntries(dir);
  const surviving: LoadedBugEntry[] = [];

  for (const entry of entries) {
    const ageLimit = entry.record.status === "resolved"
      ? BUG_REPORT_LIMITS.resolvedAgeMs
      : BUG_REPORT_LIMITS.openAgeMs;
    const anchor = entry.record.status === "resolved"
      ? entryTimestamp(entry, "resolvedAt")
      : entryTimestamp(entry, "createdAt");
    if (now - anchor > ageLimit) {
      rmSync(entry.path, { force: true });
    } else {
      surviving.push(entry);
    }
  }

  let totalBytes = surviving.reduce((sum, item) => sum + item.bytes, 0);
  if (surviving.length > BUG_REPORT_LIMITS.maxCount || totalBytes > BUG_REPORT_LIMITS.totalBytes) {
    // Eviction order: resolved oldest first, then open oldest first.
    const evictionOrder = [...surviving].sort((a, b) => {
      if (a.record.status !== b.record.status) return a.record.status === "resolved" ? -1 : 1;
      const timeA = a.record.status === "resolved" ? entryTimestamp(a, "resolvedAt") : entryTimestamp(a, "createdAt");
      const timeB = b.record.status === "resolved" ? entryTimestamp(b, "resolvedAt") : entryTimestamp(b, "createdAt");
      return timeA - timeB;
    });
    const removed = new Set<string>();
    let remainingCount = surviving.length;
    for (const candidate of evictionOrder) {
      if (remainingCount <= BUG_REPORT_LIMITS.maxCount && totalBytes <= BUG_REPORT_LIMITS.totalBytes) break;
      rmSync(candidate.path, { force: true });
      removed.add(candidate.name);
      remainingCount--;
      totalBytes -= candidate.bytes;
    }
    return surviving.filter(item => !removed.has(item.name));
  }

  return surviving;
}

function resolveLinkedIncidents(root: string, refs: readonly string[] | undefined): readonly LinkedDiagnosticIncident[] {
  if (!refs?.length) return [];
  const unique = [...new Set(refs)];
  const linked: LinkedDiagnosticIncident[] = [];
  for (const ref of unique) {
    if (!INCIDENT_REF_PATTERN.test(ref)) {
      throw new CliRefusalError(`invalid --ref "${ref}": expected incident_<uuid>`);
    }
    try {
      const incident = readDiagnosticIncident(root, ref) as {
        stage?: unknown;
        hostReported?: { symptom?: unknown };
        observedAt?: unknown;
        occurrences?: unknown;
      };
      linked.push({
        ref,
        found: true,
        stage: typeof incident.stage === "string" ? incident.stage : null,
        symptom: typeof incident.hostReported?.symptom === "string" ? incident.hostReported.symptom : "unknown",
        observedAt: typeof incident.observedAt === "string" ? incident.observedAt : null,
        occurrences: typeof incident.occurrences === "number" && Number.isSafeInteger(incident.occurrences) ? incident.occurrences : 1,
      });
    } catch {
      linked.push({ ref, found: false });
    }
  }
  return linked;
}

export function createBugReport(root: string, input: CreateBugReportInput): CreateBugReportResult {
  const titleTrimmed = input.title.trim();
  if (!titleTrimmed || /[\r\n]/.test(titleTrimmed)) {
    throw new CliRefusalError("--title must be a single non-empty line");
  }
  if (titleTrimmed.length > BUG_REPORT_LIMITS.titleChars) {
    throw new CliRefusalError(`--title exceeds ${BUG_REPORT_LIMITS.titleChars} characters`);
  }
  if (!input.body.trim()) {
    throw new CliRefusalError("bug report body must be non-empty");
  }
  const bodyBytes = Buffer.byteLength(input.body, "utf8");
  if (bodyBytes > BUG_REPORT_LIMITS.bodyBytes) {
    throw new CliRefusalError(`bug report body exceeds ${BUG_REPORT_LIMITS.bodyBytes} bytes (${bodyBytes} bytes)`);
  }

  const dir = reportsDir(root);
  const linkedDiagnosticRefs = resolveLinkedIncidents(root, input.refs);
  const redactedTitle = redactSensitiveText(titleTrimmed);
  const redactedBody = redactSensitiveText(input.body);
  const redactedCount = redactedTitle.redactedCount + redactedBody.redactedCount;
  const now = input.now ?? Date.now();
  const createdAt = new Date(now).toISOString();
  const ref = `bug_${randomUUID()}`;

  const record: BugReportRecord = {
    owner: OWNER,
    schemaVersion: 1,
    privacy: "private-local-only",
    ref,
    status: "open",
    createdAt,
    title: redactedTitle.text,
    body: redactedBody.text,
    environment: input.environment,
    linkedDiagnosticRefs,
    redactedCount,
  };

  const filePath = join(dir, `${ref}.json`);
  writeAtomicDiagnosticJson(filePath, record);
  pruneBugReports(root, now);

  return {
    ref,
    status: "open",
    createdAt,
    linkedDiagnosticRefs,
    redactedCount,
  };
}

export function listBugReports(
  root: string,
  options: { readonly status?: BugReportStatus | "all"; readonly limit?: number; readonly now?: number } = {},
): { readonly status: BugReportStatus | "all"; readonly count: number; readonly total: number; readonly reports: readonly BugReportSummary[] } {
  const status = options.status ?? "open";
  const limit = options.limit ?? 20;
  if (!["open", "resolved", "all"].includes(status)) {
    throw new CliRefusalError("invalid --status: expected open, resolved, or all");
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > BUG_REPORT_LIMITS.maxCount) {
    throw new CliRefusalError(`invalid --limit: expected integer 1..${BUG_REPORT_LIMITS.maxCount}`);
  }

  const surviving = pruneBugReports(root, options.now ?? Date.now());
  const filtered = surviving
    .filter(entry => status === "all" || entry.record.status === status)
    .sort((a, b) => entryTimestamp(b, "createdAt") - entryTimestamp(a, "createdAt"));

  const reports: BugReportSummary[] = filtered.slice(0, limit).map(({ record }) => ({
    ref: record.ref,
    status: record.status,
    createdAt: record.createdAt,
    ...(record.resolvedAt ? { resolvedAt: record.resolvedAt } : {}),
    title: record.title,
    linkedDiagnosticRefCount: record.linkedDiagnosticRefs.length,
  }));

  return { status, count: reports.length, total: filtered.length, reports };
}

export function readBugReport(root: string, ref: string): BugReportRecord {
  if (!BUG_REF_PATTERN.test(ref)) {
    throw new CliRefusalError(`invalid bug report reference: ${ref}`);
  }
  const dir = validateSafeOwnership(root);
  if (!dir) {
    throw new CliRefusalError(`bug report not found: ${ref}`);
  }
  const path = join(dir, `${ref}.json`);
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new CliRefusalError(`bug report not found: ${ref}`);
    }
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > BUG_REPORT_LIMITS.fileBytes) {
    throw new Error("unsafe bug report");
  }
  const record = JSON.parse(readFileSync(path, "utf8")) as Partial<BugReportRecord>;
  if (!isTelaDiagnosticOwner(record.owner) || record.schemaVersion !== 1 || record.ref !== ref) {
    throw new Error("bug report ownership mismatch");
  }
  return record as BugReportRecord;
}

/** Adds later evidence to a report, so one cause keeps one report. */
export function appendBugReport(root: string, input: { readonly ref: string; readonly body: string; readonly now?: number },
): { readonly ref: string; readonly status: BugReportStatus; readonly redactedCount: number } {
  const existing = readBugReport(root, input.ref);
  const added = redactSensitiveText(input.body.trim());
  const now = input.now ?? Date.now();
  const body = `${existing.body.trimEnd()}\n\n## Added ${new Date(now).toISOString()}\n${added.text}\n`;
  if (Buffer.byteLength(body, "utf8") > BUG_REPORT_LIMITS.bodyBytes) {
    throw new CliRefusalError(`the report would exceed ${BUG_REPORT_LIMITS.bodyBytes} bytes; add less text`);
  }
  const redactedCount = existing.redactedCount + added.redactedCount;
  writeAtomicDiagnosticJson(join(reportsDir(root), `${existing.ref}.json`), { ...existing, body, redactedCount });
  pruneBugReports(root, now);
  return { ref: existing.ref, status: existing.status, redactedCount };
}

export function resolveBugReport(
  root: string,
  input: { readonly ref: string; readonly note?: string; readonly now?: number },
): { readonly ref: string; readonly status: "resolved"; readonly resolvedAt: string; readonly note?: string } {
  const existing = readBugReport(root, input.ref);
  let sanitizedNote: string | undefined;
  if (input.note !== undefined) {
    const trimmed = input.note.trim();
    if (trimmed.length > BUG_REPORT_LIMITS.noteChars) {
      throw new CliRefusalError(`--note exceeds ${BUG_REPORT_LIMITS.noteChars} characters`);
    }
    if (trimmed) sanitizedNote = redactSensitiveText(trimmed).text;
  }
  const now = input.now ?? Date.now();
  const resolvedAt = existing.status === "resolved" && existing.resolvedAt
    ? existing.resolvedAt
    : new Date(now).toISOString();
  const updated: BugReportRecord = {
    ...existing,
    status: "resolved",
    resolvedAt,
    ...(sanitizedNote !== undefined ? { note: sanitizedNote } : existing.note !== undefined ? { note: existing.note } : {}),
  };
  const dir = reportsDir(root);
  writeAtomicDiagnosticJson(join(dir, `${existing.ref}.json`), updated);
  pruneBugReports(root, now);
  return {
    ref: updated.ref,
    status: "resolved",
    resolvedAt,
    ...(updated.note !== undefined ? { note: updated.note } : {}),
  };
}
