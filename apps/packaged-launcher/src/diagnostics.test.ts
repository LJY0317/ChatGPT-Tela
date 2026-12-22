import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { privateDiagnosticCaptureEnabled } from "@tela/core";
import { runPackagedDiagnosticsCommand } from "./diagnostics";

test("packaged diagnostics rejects malformed capture without changing capture policy", () => {
  const logsRoot = mkdtempSync(join(tmpdir(), "tela-packaged-diagnostics-"));
  try {
    for (const args of [
      ["diagnostics", "capture", "--minutes"],
      ["diagnostics", "capture", "--minutes", "2", "--minutes", "3"],
      ["diagnostics", "capture", "--path", "/outside"],
      ["diagnostics", "capture", "--mode", "unknown"],
      ["diagnostics", "capture", "--mode", "until-disabled", "--minutes", "1"],
      ["diagnostics", "unknown"],
    ]) expect(() => runPackagedDiagnosticsCommand(args, { logsRoot })).toThrow();
    expect(existsSync(join(logsRoot, "diagnostics", "capture-policy.json"))).toBe(false);
    expect(runPackagedDiagnosticsCommand(["diagnostics", "capture-status"], { logsRoot })).toMatchObject({ enabled: false, mode: "off", privacy: "private-local-only" });
    runPackagedDiagnosticsCommand(["diagnostics", "capture", "--minutes", "2"], { logsRoot });
    expect(privateDiagnosticCaptureEnabled(join(logsRoot, "diagnostics"))).toBe(true);
    const result=runPackagedDiagnosticsCommand(["diagnostics", "capture", "--mode", "until-disabled"], { logsRoot });
    expect(result).toMatchObject({ enabled:true, mode:"until-disabled", privacy:"private-local-only" });
    expect(privateDiagnosticCaptureEnabled(join(logsRoot, "diagnostics"))).toBe(true);
    expect(runPackagedDiagnosticsCommand(["diagnostics", "capture-status"], { logsRoot })).toMatchObject({ enabled: true, mode: "until-disabled" });
    runPackagedDiagnosticsCommand(["diagnostics", "capture"], { logsRoot });
    expect(privateDiagnosticCaptureEnabled(join(logsRoot, "diagnostics"))).toBe(false);
  } finally { rmSync(logsRoot, { recursive: true, force: true }); }
});

test("packaged incidents use bounded product sources and never embed private payload", () => {
  const logsRoot = mkdtempSync(join(tmpdir(), "tela-packaged-diagnostics-"));
  try {
    writeFileSync(join(logsRoot, "web.diagnostics.jsonl"), JSON.stringify({
      ts: "2026-10-08T00:00:00Z", event: "chatgpt_tela_work", stage: "web_turn_timeout",
      prompt: "synthetic private payload", url: "https://synthetic-private.example",
    }) + "\n");
    const record = runPackagedDiagnosticsCommand(["diagnostics", "record", "--at",
      "2026-10-08T00:00:01Z", "--symptom", "response-stalled"], { logsRoot }) as { ref: string };
    const inspected = JSON.stringify(runPackagedDiagnosticsCommand(
      ["diagnostics", "inspect", "--ref", record.ref], { logsRoot }));
    expect(inspected).toContain("web_turn_timeout");
    expect(inspected).not.toContain("synthetic private payload");
    expect(inspected).not.toContain("synthetic-private.example");
    expect(inspected).not.toContain(logsRoot);
    const list = runPackagedDiagnosticsCommand(["diagnostics"], { logsRoot }) as { incidents: unknown[] };
    expect(list.incidents).toHaveLength(1);
  } finally { rmSync(logsRoot, { recursive: true, force: true }); }
});


test("packaged report origins are bounded and never claim host proof", () => {
  const logsRoot = mkdtempSync(join(tmpdir(), "tela-report-origin-"));
  const at = "2026-10-15T01:00:00.000Z";
  try {
    for (const [origin, expected] of [["worker-report", "worker-report"], ["user-observation", "user-observation"], ["host-error", "host-error"], [undefined, "unspecified"]] as const) {
      const args = ["diagnostics", "record", "--at", at, "--symptom", "tool-review-blocked"];
      if (origin) args.push("--report-origin", origin);
      const record = runPackagedDiagnosticsCommand(args, { logsRoot }) as { ref: string };
      const inspection = runPackagedDiagnosticsCommand(["diagnostics", "inspect", "--ref", record.ref], { logsRoot });
      expect(inspection).toMatchObject({ hostReported: { origin: expected, originProven: false } });
      const activity = runPackagedDiagnosticsCommand(["diagnostics", "activity", "--at", at, ...(origin ? ["--report-origin", origin] : [])], { logsRoot });
      expect(activity).toMatchObject({ hostReported: { origin: expected, originProven: false } });
    }
    expect((runPackagedDiagnosticsCommand(["diagnostics", "list"], { logsRoot }) as { incidents: unknown[] }).incidents.length).toBeGreaterThan(0);
    const before = readdirSync(join(logsRoot, "diagnostics", "incidents")).sort();
    for (const tail of [["--report-origin", "incorrect"], ["--report-origin"], ["--report-origin", "worker-report", "--report-origin", "host-error"]]) {
      expect(() => runPackagedDiagnosticsCommand(["diagnostics", "record", "--at", at, ...tail], { logsRoot })).toThrow();
    }
    expect(() => runPackagedDiagnosticsCommand(["diagnostics", "inspect", "--report-origin", "worker-report"], { logsRoot })).toThrow();
    expect(readdirSync(join(logsRoot, "diagnostics", "incidents")).sort()).toEqual(before);
    expect(existsSync(join(logsRoot, "diagnostics", "capture-policy.json"))).toBe(false);
  } finally { rmSync(logsRoot, { recursive: true, force: true }); }
});
