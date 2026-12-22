import { analyzeDiagnosticEvents, DIAGNOSTIC_LIMITS, HOST_SYMPTOMS, HOST_REPORT_ORIGINS, listDiagnosticIncidents, readDiagnosticIncident,
  readDiagnosticSources, diagnosticLogPaths, setPrivateDiagnosticCapture, privateDiagnosticCaptureStatus, writeDiagnosticIncident, type HostSymptom, type HostReportOrigin } from "./diagnostic-store";
import { join } from "node:path";

export function diagnosticSourcePaths(logsRoot: string): readonly string[] {
  return Object.freeze(["gateway", "chat", "web"].flatMap(service => {
    const source = join(logsRoot, `${service}.log.diagnostics.jsonl`);
    const packaged = join(logsRoot, `${service}.diagnostics.jsonl`);
    return [source, packaged].flatMap(diagnosticLogPaths);
  }));
}

/** One canonical entry point; raw private artifacts are never embedded in a report. */
export function diagnosticCenter(root: string, paths: readonly string[], command: string | undefined,
  option: (name: string) => string | undefined): unknown {
  if (command === "list") return { privacy: "structural-only", incidents: listDiagnosticIncidents(root) };
  if (command === "capture-status") return { ...privateDiagnosticCaptureStatus(root), privacy: "private-local-only",
    retention: { days: DIAGNOSTIC_LIMITS.privateAgeMs / 86400000, bytes: DIAGNOSTIC_LIMITS.privateBytes } };
  if (command === "inspect") return readDiagnosticIncident(root, option("--ref") ?? "");
  if (command === "capture") {
    const mode = option("--mode"), minutes = option("--minutes");
    if (mode !== undefined && (mode !== "until-disabled" || minutes !== undefined)) throw new Error("capture requires --minutes 0..60 or --mode until-disabled, not both");
    return setPrivateDiagnosticCapture(root, mode === "until-disabled" ? mode : Number(minutes ?? 0));
  }
  if (command !== "record" && command !== "activity") return undefined;
  const at = option("--at");
  if (command === "record" && !at) throw new Error("record requires --at <ISO-time> and an explicit host symptom");
  const symptom = option("--symptom") ?? "unknown";
  if (!(HOST_SYMPTOMS as readonly string[]).includes(symptom)) throw new Error("invalid host symptom");
  const operation = option("--operation"); const recovered = option("--recovered-at"); const output = option("--output-started-at");
  const reportOrigin = option("--report-origin");
  if (reportOrigin !== undefined && !(HOST_REPORT_ORIGINS as readonly string[]).includes(reportOrigin)) throw new Error("invalid host report origin");
  const atMs = at ? Date.parse(at) : Date.now(), minutes = Number(option("--minutes") ?? 5);
  if (!Number.isFinite(atMs) || !Number.isInteger(minutes) || minutes < 1 || minutes > 120) throw new Error("invalid incident window");
  // Select the incident interval before the per-source event cap, within the same byte budget.
  const source = readDiagnosticSources(paths, { fromMs: atMs - minutes * 60000, toMs: atMs + minutes * 60000 });
  const analysis = analyzeDiagnosticEvents({ events: source.events, atMs,
    minutes, symptom: symptom as HostSymptom,
    ...(reportOrigin ? { reportOrigin: reportOrigin as HostReportOrigin } : {}),
    ...(operation ? { operationFingerprint: operation } : {}),
    ...(recovered ? { recoveredAtMs: Date.parse(recovered) } : {}),
    ...(output ? { outputStartedAtMs: Date.parse(output) } : {}),
  });
  const result = { ...analysis, sourceCoverage: source.coverage, sourceLimitReached: source.sourceLimitReached, byteLimitReached: source.byteLimitReached, excludedTestEvents: source.excludedTestEvents };
  return command === "record" ? { ...result, ref: writeDiagnosticIncident(root, result) } : result;
}
