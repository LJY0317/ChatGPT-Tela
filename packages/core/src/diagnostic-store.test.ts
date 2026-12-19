import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { diagnosticFingerprint, emitDiagnosticEvent, emitDiagnosticIncident } from "./diagnostic-events";
import { diagnosticContext, withDiagnosticContext } from "./diagnostic-context";
import { traceDiagnosticToolCall } from "./diagnostic-trace";
import { analyzeDiagnosticEvents, DIAGNOSTIC_LIMITS, listDiagnosticIncidents, privateDiagnosticCaptureEnabled, readDiagnosticIncident,
  diagnosticLogPaths, pruneDiagnosticLogs, readDiagnosticSources, readDiagnosticTail, setPrivateDiagnosticCapture, structuralDiagnosticEvent, writeDiagnosticIncident, writePrivateDiagnosticArtifact } from "./diagnostic-store";
const directories: string[] = [];
const original = process.env.TELA_DIAGNOSTIC_FILE;
function fixture() { const root = mkdtempSync(join(tmpdir(),"tela-diagnostics-test-")); directories.push(root); return root; }
afterEach(async () => { await new Promise<void>(resolve => setImmediate(resolve)); if (original) process.env.TELA_DIAGNOSTIC_FILE=original; else delete process.env.TELA_DIAGNOSTIC_FILE; for (const root of directories.splice(0)) rmSync(root,{recursive:true,force:true}); });
const fp = (value: string) => diagnosticFingerprint(value);
const event = (stage: string, extra: Record<string,unknown> = {}, at = "2026-10-05T00:00:00.000Z") => structuralDiagnosticEvent({ts:at,event:"chatgpt_tela_test",stage,...extra})!;
test("Chat read action classification survives structural diagnostic storage with closed values", () => {
  for (const value of ["read", "read_many", "other", "unknown"]) {
    expect(event("mcp_rpc_received", { chat_action_class: value }).chat_action_class).toBe(value);
  }
  for (const value of ["private_path", "read:private", "", null, true, 1]) {
    expect(event("mcp_rpc_received", { chat_action_class: value })).not.toHaveProperty("chat_action_class");
  }
  const file = join(fixture(), "events.jsonl");
  writeFileSync(file, JSON.stringify({ ts: "2026-10-05T00:00:00.000Z", event: "chatgpt_tela_mcp",
    stage: "mcp_rpc_received", chat_action_class: "read_many", secret: "private source" }) + "\n");
  expect(readDiagnosticTail(file).events[0]).toMatchObject({ chat_action_class: "read_many" });
  expect(JSON.stringify(readDiagnosticTail(file))).not.toContain("private source");
});
test("provider restriction classification survives structural projection without arbitrary error text", () => {
  expect(event("web_delegation_failed", { provider_reason: "unusual_activity" }).provider_reason).toBe("unusual_activity");
  expect(event("web_delegation_failed", { provider_reason: "private_error_text" })).not.toHaveProperty("provider_reason");
});
test("observation provenance survives structural event and incident readback with closed values", () => {
  const root = fixture(), center = join(root, "diagnostics"), file = join(root, "events.jsonl");
  const ts = new Date().toISOString();
  writeFileSync(file, JSON.stringify({ ts, event: "chatgpt_tela_work", stage: "web_observation_failed",
    observation_state: "probable", observation_evidence_class: "composer_readback_unproven",
    observation_evidence_count: 20, prompt: "private prompt", provider_detail: "private provider detail" }) + "\n");
  const row = readDiagnosticTail(file).events.at(-1)!;
  expect(row).toMatchObject({ observation_state: "probable", observation_evidence_class: "composer_readback_unproven",
    observation_evidence_count: 20 });
  expect(JSON.stringify(row)).not.toContain("private");
  const ref = writeDiagnosticIncident(center, { stage: row.stage, observedAt: ts, timeline: [row] });
  expect(readDiagnosticIncident(center, ref)).toMatchObject({ timeline: [expect.objectContaining({
    observation_state: "probable", observation_evidence_class: "composer_readback_unproven",
    observation_evidence_count: 20,
  })] });
  const invalid = event("web_observation_failed", { observation_state: "private", observation_evidence_class: "private browser detail" });
  expect(invalid).not.toHaveProperty("observation_state");
  expect(invalid).not.toHaveProperty("observation_evidence_class");
});
test("canonical evidence survives log rotation with common window, privacy, origin and duplicate filtering", () => {
  const root = fixture(), center = join(root, "diagnostics"), path = join(root, "events.jsonl");
  const at = Date.now(), ts = new Date(at).toISOString();
  const row = event("native_context_source_rejected", { source_estimate: 131919,
    input_budget: 98905, content: "PRIVATE SOURCE" }, ts);
  writeDiagnosticIncident(center, { stage: row.stage, observedAt: ts, timeline: [row,
    event("test_failed", { environment: "test" }, ts), event("test_failed", {}, new Date(at - 60000).toISOString())] });
  writeFileSync(path, JSON.stringify(Object.fromEntries(Object.entries(row).reverse())) + "\n");
  const window = { fromMs: at - 1000, toMs: at + 1000 };
  const merged = readDiagnosticSources([path], window, [center]);
  expect(merged.events).toEqual([row]);
  expect(merged.incidentsRead).toBe(1);
  expect(merged.excludedTestEvents).toBe(1);
  expect(JSON.stringify(merged)).not.toContain("PRIVATE SOURCE");
  writeFileSync(path, "");
  expect(readDiagnosticSources([path], window, [center]).events).toEqual([row]);
});
test("preparation provenance survives emitted failure and canonical incident inspection", async () => {
  const root = fixture(), file = join(root, "events.jsonl");
  process.env.TELA_DIAGNOSTIC_FILE = file;
  emitDiagnosticEvent("chatgpt_tela_profile_startup", "web_admission_failed", {
    proof_stage: "model-discovery", reason_class: "unknown",
  });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(readDiagnosticTail(file).events.at(-1)).toMatchObject({
    stage: "web_admission_failed", proof_stage: "model-discovery", reason_class: "unknown",
  });
  const center = join(root, "diagnostics");
  const records = listDiagnosticIncidents(center);
  expect(records).toHaveLength(1);
  const inspected = readDiagnosticIncident(center, records[0]!.ref);
  expect(inspected).toMatchObject({ timeline: expect.arrayContaining([expect.objectContaining({
    stage: "web_admission_failed", proof_stage: "model-discovery", reason_class: "unknown",
  })]) });
});
test("preparation exception category survives redaction and incident readback", async () => {
  const root = fixture(), file = join(root, "events.jsonl");
  process.env.TELA_DIAGNOSTIC_FILE = file;
  emitDiagnosticEvent("chatgpt_tela_work", "web_preparation_failed", {
    phase: "context_plan", planner_stage: "checkpoint_lookup", planner_substage: "working_checkpoint_publication_read",
    reason_class: "unclassified", error_kind: "type_error",
  });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(readDiagnosticTail(file).events.at(-1)).toMatchObject({
    stage: "web_preparation_failed", phase: "context_plan", planner_stage: "checkpoint_lookup",
    planner_substage: "working_checkpoint_publication_read", error_kind: "type_error",
  });
  expect(event("web_preparation_failed", { error_kind: "private/path" }).error_kind).toBeUndefined();
  expect(event("web_preparation_failed", { planner_substage: "private/path" }).planner_substage).toBeUndefined();
  const center = join(root, "diagnostics"), records = listDiagnosticIncidents(center);
  expect(records).toHaveLength(1);
  expect(readDiagnosticIncident(center, records[0]!.ref)).toMatchObject({ timeline: expect.arrayContaining([expect.objectContaining({
    stage: "web_preparation_failed", planner_stage: "checkpoint_lookup",
    planner_substage: "working_checkpoint_publication_read", reason_class: "unclassified", error_kind: "type_error",
  })]) });
});
test("proof stages accept only classified preparation stages", () => {
  for (const stage of ["account", "model-discovery", "connector", "readiness"]) {
    expect(event("web_admission_failed", { proof_stage: stage }).proof_stage).toBe(stage);
  }
  for (const stage of ["unclassified_private_detail", "/private/fixture", true, 1, null]) {
    expect(event("web_admission_failed", { proof_stage: stage })).not.toHaveProperty("proof_stage");
  }
});
test("checkpoint source kinds remain classified and content-free in incident records", () => {
  for (const kind of ["native-visible-prefix", "native-request-prefix"]) {
    expect(event("native_visible_prefix_checkpoint_started", { source_kind: kind }).source_kind).toBe(kind);
  }
  expect(event("native_visible_prefix_checkpoint_started", { source_kind: "private_source_text" })).not.toHaveProperty("source_kind");
});
test("planner substages survive canonical filtering and reject arbitrary strings", async () => {
  const root = fixture(), file = join(root, "events.jsonl");
  process.env.TELA_DIAGNOSTIC_FILE = file;
  emitDiagnosticEvent("chatgpt_tela_work", "web_preparation_failed", {
    phase: "context_plan", planner_stage: "native_continuity", reason_class: "unclassified",
  });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(readDiagnosticTail(file).events.at(-1)).toMatchObject({
    planner_stage: "native_continuity", reason_class: "unclassified",
  });
  const incidents = listDiagnosticIncidents(join(root, "diagnostics"));
  expect(incidents).toHaveLength(1);
  expect(readDiagnosticIncident(join(root, "diagnostics"), incidents[0]!.ref)).toMatchObject({
    timeline: expect.arrayContaining([expect.objectContaining({planner_stage: "native_continuity"})]),
  });
  expect(event("web_preparation_failed", { planner_stage: "private_source_location" }))
    .not.toHaveProperty("planner_stage");
});
test("incident selection preserves early approval evidence despite later unrelated event pressure", () => {
  const root = fixture(), file = join(root,"events.jsonl"), at = Date.parse("2026-10-05T00:00:00Z");
  const selected = event("approval_wait_transition",{phase:"input_received",operation_fingerprint:fp("owned")});
  writeFileSync(file,[selected,...Array.from({length:4101},()=>event("tool_started",{},"2026-10-05T01:00:00Z"))].map(row=>JSON.stringify(row)).join("\n")+"\n");
  expect(readDiagnosticTail(file).events.some(row=>row.phase==="input_received")).toBe(true);
  const read=readDiagnosticSources([file],{fromMs:at-1000,toMs:at+1000});
  expect(read.events).toEqual([selected]);expect(read.coverage[0]).toMatchObject({windowSelected:true,outsideWindowRows:4101,eventLimitReached:false,truncated:false});
});
test("coverage records malformed and oversized evidence without leaking skipped content",()=>{
  const root=fixture(),file=join(root,"events.jsonl");
  writeFileSync(file,"private malformed\n"+"PRIVATE".repeat(1500)+"\n"+JSON.stringify(event("tool_started"))+"\n");
  const read=readDiagnosticTail(file);expect(read).toMatchObject({malformedRows:1,oversizedRows:1});expect(read.events).toHaveLength(1);
  expect(JSON.stringify(read)).not.toMatch(/PRIVATE|private malformed/);
  expect(()=>readDiagnosticTail(file,1024,{fromMs:2,toMs:1})).toThrow("invalid diagnostic window");
});
test("approval and admitted tool receipts do not prove a later host review or execution",()=>{
  const operation=fp("owned"),other=fp("unrelated"),at=Date.parse("2026-10-05T00:00:10Z");
  const rows=[event("approval_wait_transition",{operation_fingerprint:operation,phase:"dispatch_sent"}),
    event("approval_wait_transition",{operation_fingerprint:operation,phase:"input_received"}),
    event("approval_wait_transition",{operation_fingerprint:operation,phase:"card_cleared"}),
    event("native_tool_queued",{operation_fingerprint:operation}),event("native_tool_delivery_committed",{operation_fingerprint:operation}),
    event("native_tool_result_received",{operation_fingerprint:operation}),
    event("native_tool_result_error",{operation_fingerprint:other,message_signal_observed:true}),
    event("native_tool_result_error",{operation_fingerprint:operation},"2026-10-05T00:00:11Z")];
  const report=analyzeDiagnosticEvents({events:rows,atMs:at,operationFingerprint:operation,symptom:"tool-review-blocked",reportOrigin:"worker-report"});
  expect(report.hostReported).toMatchObject({symptom:"tool-review-blocked",origin:"worker-report",originProven:false});
  expect(report.boundaries.toolEvidence).toEqual({correlationSelected:true,approvalDispatches:1,approvalInputReceipts:1,approvalCardsCleared:1,
    nativeQueued:1,nativeDelivered:1,nativeResults:1,reportedErrors:0,incompleteInspections:0,
    preDispatchCoverage:"external-host-unobservable",
    originProven:false,executionProven:false});
  expect(report.gaps.join()).toContain("before Tela ingress");
});
test("ownership and inspection witnesses survive canonical filtering without payload or input details", () => {
  const row = event("web_turn_ownership_observed", { payload_state: "unavailable", anchor_state: "matching", first_reason_class: "ambiguous_author_root",
    author_root_available: false, action: "close_to_hide", owned_input: false, input_count: 1,
    key: "private keystroke", prompt: "private question", coordinates: "private position" });
  expect(row).toMatchObject({ payload_state: "unavailable", anchor_state: "matching", author_root_available: false,
    action: "close_to_hide", owned_input: false, input_count: 1, first_reason_class: "ambiguous_author_root" });
  expect(JSON.stringify(row)).not.toContain("private");
});
test("rendered author state and checkpoint lifecycle remain distinct structural evidence", () => {
  const row = event("web_turn_ownership_observed", {payload_state: "causal", rendered_payload_state: "changed",
    causal_receipt: true, anchor_state: "matching", input_boundary_available: true,
    submission_accepted: true, completion_observed: false, result_persisted: false, surface_released: true,
    prompt: "private prompt", body: "private body", providerOperationId: "private operation"});
  expect(row).toMatchObject({payload_state: "causal", rendered_payload_state: "changed", causal_receipt: true,
    submission_accepted: true, completion_observed: false, result_persisted: false, surface_released: true});
  expect(JSON.stringify(row)).not.toContain("private");
  expect(event("web_turn_ownership_observed", {rendered_payload_state: "arbitrary_display"}).rendered_payload_state).toBeUndefined();
});
test("bounded reader explicitly reports truncation and never follows source symlinks", () => {
  const root=fixture(); const file=join(root,"events.jsonl"); const row=JSON.stringify(event("completed", {prompt:"private", path:"/private/path", count:1}))+"\n";
  writeFileSync(file,row.repeat(50)); const result=readDiagnosticTail(file,512);
  expect(result.truncated).toBe(true); expect(result.bytesRead).toBe(512); expect(JSON.stringify(result)).not.toContain("private");
  symlinkSync(file,join(root,"link")); expect(readDiagnosticTail(join(root,"link")).state).toBe("unavailable");
  expect(readDiagnosticSources([file,file]).sourceLimitReached).toBe(false);
});
test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("diagnostic file open permission failure is reported as access denied", () => {
  const file = join(fixture(), "events.jsonl");
  writeFileSync(file, "", { mode: 0o000 });
  try { expect(readDiagnosticTail(file)).toMatchObject({ state: "unavailable", reason: "access_denied" }); }
  finally { chmodSync(file, 0o600); }
});
test("parent transport correlation and report-time process state remain separate from host continuation", () => {
  const operation=fp("operation"), request=fp("request"), child=fp("child"), scope=fp("scope");
  const rows=[event("process_started",{operation_fingerprint:operation,request_fingerprint:request,scope_fingerprint:scope}),
    event("http_response_finished",{request_fingerprint:child,parent_fingerprint:request},"2026-10-05T00:00:01Z"),
    event("process_settled",{operation_fingerprint:operation,scope_fingerprint:scope},"2026-10-05T00:00:03Z")];
  const report=analyzeDiagnosticEvents({events:rows,atMs:Date.parse("2026-10-05T00:00:02Z"),operationFingerprint:operation,symptom:"response-stalled"});
  expect(report.timeline).toHaveLength(3); expect(report.boundaries.transportEvents).toBe(1);
  expect(report.boundaries.processEvidence?.stage).toBe("process_started"); expect(report.boundaries.hostContinuation).toBe("unverified");
  expect(report.boundaries.otherScopeCount).toBe(0);
});
test("owned incident retention preserves foreign data and rebuilds discovery within the count cap", () => {
  const root=fixture(); for (let i=0;i<DIAGNOSTIC_LIMITS.incidentCount+1;i++) writeDiagnosticIncident(root,{stage:"test_failed",observedAt:new Date().toISOString(),timeline:[event("test_failed")]});
  const foreign=join(root,"incidents","incident_00000000-0000-0000-0000-000000000000.json"); writeFileSync(foreign,JSON.stringify({owner:"other",secret:"foreign"}));
  const records=listDiagnosticIncidents(root); expect(records).toHaveLength(DIAGNOSTIC_LIMITS.incidentCount);
  expect(readFileSync(foreign,"utf8")).toContain("foreign"); expect(readDiagnosticIncident(root,records[0]!.ref)).toMatchObject({owner:"tela-diagnostics-v1"});
  expect(readFileSync(join(root,"START-HERE.md"),"utf8")).toContain("diagnostics inspect");
  expect(()=>readDiagnosticIncident(root,"../../secret")).toThrow();
}, 60_000); // Writes and rescans the full incident cap; slow on NTFS.
test("private capture is off, expires without polling, and pairs are bounded", () => {
  const root=fixture(); const capture=()=>writePrivateDiagnosticArtifact(root,{kind:"html",bytes:Buffer.from("private conversation"),operationFingerprint:fp("op")});
  expect(privateDiagnosticCaptureEnabled(root)).toBe(false); expect(capture()).toBeUndefined();
  setPrivateDiagnosticCapture(root,1); for (let i=0;i<20;i++) capture();
  expect(readdirSync(join(root,"private"))).toHaveLength(40);
  const ref=writeDiagnosticIncident(root,{stage:"approval_card_anomaly",observedAt:new Date().toISOString(),timeline:[event("approval_card_anomaly",{operation_fingerprint:fp("op")})]});
  const incident=JSON.stringify(readDiagnosticIncident(root,ref)); expect(incident).toContain("privateArtifacts"); expect(incident).not.toContain("private conversation");
  writeFileSync(join(root,"capture-policy.json"),JSON.stringify({owner:"chatgpt-tela-diagnostics-v1",enabledUntil:Date.now()-1})); expect(capture()).toBeUndefined();
});
test("normal producer order retains exact capture receipt and availability after pruning", () => {
  const root = fixture(); setPrivateDiagnosticCapture(root, "until-disabled");
  const operation = fp("availability-one-operation");
  const older = writePrivateDiagnosticArtifact(root, { kind: "jpg", bytes: Buffer.from("older screen"), operationFingerprint: operation })!;
  const previous = new Date(Date.now() - 120000);
  for (const suffix of [".jpg", ".meta.json"]) utimesSync(join(root, "private", older + suffix), previous, previous);
  const current = writePrivateDiagnosticArtifact(root, { kind: "html", bytes: Buffer.from("current screen"), operationFingerprint: operation })!;
  const eventAt = new Date().toISOString();
  const ref = writeDiagnosticIncident(root, { stage: "web_turn_failed", observedAt: eventAt,
    timeline: [event("private_capture_recorded", { operation_fingerprint: operation }, eventAt),
      event("web_turn_failed", { operation_fingerprint: operation }, eventAt)], capturedArtifactRefs: [current] });
  const stored = readDiagnosticIncident(root, ref) as any;
  expect(stored.privateArtifacts.map((item: any) => item.ref)).toEqual([current]);
  expect(stored.privateArtifactCount).toBe(1);
  expect(stored.availablePrivateArtifactCount).toBe(1);
  expect(listDiagnosticIncidents(root, true)[0]!.availablePrivateArtifactCount).toBe(1);

  // Simulate normal age eviction with the existing retention pass. No live evidence is touched.
  const expired = new Date(Date.now() - DIAGNOSTIC_LIMITS.privateAgeMs - 60000);
  for (const suffix of [".html", ".meta.json"]) utimesSync(join(root, "private", current + suffix), expired, expired);
  listDiagnosticIncidents(root);
  const inspected = readDiagnosticIncident(root, ref) as any;
  expect(inspected.privateArtifactCount).toBe(1);
  expect(inspected.privateArtifacts[0].ref).toBe(current);
  expect(inspected.availablePrivateArtifactCount).toBe(0);
  expect(inspected.availablePrivateArtifacts).toEqual([]);
  expect(listDiagnosticIncidents(root, true)[0]!.availablePrivateArtifactCount).toBe(0);
  expect(readdirSync(join(root, "private"))).not.toContain(current + ".html");
  expect(readdirSync(join(root, "private"))).toContain(older + ".jpg");
});

test("prior capture is excluded despite matching operation and earlier event", () => {
  const root=fixture(); setPrivateDiagnosticCapture(root,"until-disabled");
  const operation=fp("prior-capture");
  const older=writePrivateDiagnosticArtifact(root,{kind:"jpg",bytes:Buffer.from("earlier"),operationFingerprint:operation})!;
  const current=writePrivateDiagnosticArtifact(root,{kind:"html",bytes:Buffer.from("current"),operationFingerprint:operation})!;
  const at=new Date().toISOString();
  const ref=writeDiagnosticIncident(root,{stage:"private_capture_recorded",observedAt:at,
    timeline:[event("private_capture_recorded",{operation_fingerprint:operation},new Date(Date.now()-60000).toISOString()),
      event("private_capture_recorded",{operation_fingerprint:operation},at)],capturedArtifactRefs:[current]});
  expect((readDiagnosticIncident(root,ref) as any).privateArtifacts.map((a:any)=>a.ref)).toEqual([current]);
  expect(readdirSync(join(root,"private"))).toContain(older+".jpg");
});

test("same-operation other capture is not attributed to another incident", () => {
  const root=fixture(); setPrivateDiagnosticCapture(root,"until-disabled");
  const operation=fp("shared-operation");
  const first=writePrivateDiagnosticArtifact(root,{kind:"html",bytes:Buffer.from("first"),operationFingerprint:operation})!;
  const second=writePrivateDiagnosticArtifact(root,{kind:"jpg",bytes:Buffer.from("second"),operationFingerprint:operation})!;
  const at=new Date().toISOString();
  const timeline=[event("private_capture_recorded",{operation_fingerprint:operation},at)];
  const a=writeDiagnosticIncident(root,{stage:"first_capture",observedAt:at,timeline,capturedArtifactRefs:[first]});
  const b=writeDiagnosticIncident(root,{stage:"second_capture",observedAt:at,timeline,capturedArtifactRefs:[second]});
  expect((readDiagnosticIncident(root,a) as any).privateArtifacts.map((v:any)=>v.ref)).toEqual([first]);
  expect((readDiagnosticIncident(root,b) as any).privateArtifacts.map((v:any)=>v.ref)).toEqual([second]);
});

test("JSON private artifacts resolve their existing metadata pair during retention scans", () => {
  const root=fixture(); setPrivateDiagnosticCapture(root,"until-disabled");
  const ref=writePrivateDiagnosticArtifact(root,{kind:"json",bytes:Buffer.from("private JSON evidence"),operationFingerprint:fp("json-artifact")});
  expect(ref).toBeDefined();
  const names=readdirSync(join(root,"private"));
  expect(names).toContain(`${ref}.json`); expect(names).toContain(`${ref}.meta.json`);
  expect(readFileSync(join(root,"private",`${ref}.json`),"utf8")).toBe("private JSON evidence");
});
test("ongoing private capture persists with the same retention and can be explicitly stopped", () => {
  const root=fixture();
  const enabled=setPrivateDiagnosticCapture(root,"until-disabled");
  expect(enabled).toMatchObject({ enabled:true, mode:"until-disabled", minutes:null, privacy:"private-local-only", retention:{days:7,bytes:64*1024*1024} });
  expect(privateDiagnosticCaptureEnabled(root)).toBe(true);
  for(let i=0;i<20;i++)writePrivateDiagnosticArtifact(root,{kind:"json",bytes:Buffer.from("private evidence"),operationFingerprint:fp("ongoing")});
  expect(readdirSync(join(root,"private"))).toHaveLength(40);
  setPrivateDiagnosticCapture(root,0);
  expect(privateDiagnosticCaptureEnabled(root)).toBe(false);
  expect(writePrivateDiagnosticArtifact(root,{kind:"json",bytes:Buffer.from("stopped"),operationFingerprint:fp("ongoing")})).toBeUndefined();
});
test("tool JSON churn cannot evict renderer evidence within the existing retention budget", () => {
  const root=fixture(); setPrivateDiagnosticCapture(root,"until-disabled");
  const browser=writePrivateDiagnosticArtifact(root,{kind:"html",bytes:Buffer.from("local renderer evidence"),operationFingerprint:fp("browser")});
  for(let i=0;i<64;i++) writePrivateDiagnosticArtifact(root,{kind:"json",bytes:Buffer.from("tool traffic"),operationFingerprint:fp("tool")});
  const names=readdirSync(join(root,"private"));
  expect(names).toContain(`${browser}.html`); expect(names).toContain(`${browser}.meta.json`);
  expect(names).toHaveLength(130);
});
test("ongoing capture refuses malformed or foreign policy and symlink policy files", () => {
  const root=fixture();setPrivateDiagnosticCapture(root,"until-disabled");
  const path=join(root,"capture-policy.json");
  for(const record of [{owner:"other",mode:"until-disabled",enabledUntil:0},
    {owner:"chatgpt-tela-diagnostics-v1",mode:"until-disabled",enabledUntil:1},
    {owner:"chatgpt-tela-diagnostics-v1",mode:"unknown",enabledUntil:Date.now()+60000}]) {
    writeFileSync(path,JSON.stringify(record));expect(privateDiagnosticCaptureEnabled(root)).toBe(false);
  }
  rmSync(path);const target=join(root,"target.json");
  writeFileSync(target,JSON.stringify({owner:"chatgpt-tela-diagnostics-v1",mode:"until-disabled",enabledUntil:0}));
  symlinkSync(target,path);expect(privateDiagnosticCaptureEnabled(root)).toBe(false);
});
test("concurrent tool calls retain originating request even when abort is delivered elsewhere", async () => {
  const root=fixture(); const file=join(root,"events.jsonl"); process.env.TELA_DIAGNOSTIC_FILE=file;
  const controller=new AbortController(); let finish!: (value:unknown)=>void;
  const first=withDiagnosticContext({request_fingerprint:fp("first")},()=>traceDiagnosticToolCall("read",{secret:"never log"},{signal:controller.signal,requestId:1},()=>new Promise(resolve=>{finish=resolve;})));
  await withDiagnosticContext({request_fingerprint:fp("second")},()=>traceDiagnosticToolCall("read",{}, {},async()=>{controller.abort(); return {isError:true};}));
  finish({content:"private result"}); await first;
  const rows=readDiagnosticTail(file).events; expect(rows.find(row=>row.stage==="tool_abort_signalled")?.request_fingerprint).toBe(fp("first"));
  expect(rows.filter(row=>row.stage==="tool_settled")).toHaveLength(2); expect(diagnosticContext()).toEqual({});
  expect(readFileSync(file,"utf8")).not.toContain("private result"); expect(readFileSync(file,"utf8")).not.toContain("never log");
});
test("invalid diagnostic metadata cannot stop primary tools; original exception survives", async () => {
  expect(await traceDiagnosticToolCall("x".repeat(20000),{}, {requestId:"x".repeat(20000)},async()=>42)).toBe(42);
  const error=new Error("primary"); try { await traceDiagnosticToolCall("read",{}, {},async()=>{throw error;}); throw new Error("missing failure"); } catch (caught) { expect(caught).toBe(error); }
});
test("failure bursts create a canonical incident asynchronously and coalesce file work", async () => {
  const root=fixture(); process.env.TELA_DIAGNOSTIC_FILE=join(root,"events.jsonl");
  emitDiagnosticEvent("chatgpt_tela_test","turn_failed"); emitDiagnosticEvent("chatgpt_tela_test","turn_failed");
  await new Promise<void>(resolve=>setImmediate(resolve)); const records=listDiagnosticIncidents(join(root,"diagnostics"));
  expect(records).toHaveLength(1); expect(readDiagnosticIncident(join(root,"diagnostics"),records[0]!.ref)).toMatchObject({occurrences:2});
});
test("explicit failure incident returns a reference only after the matching file is readable", () => {
  const root = fixture();
  process.env.TELA_DIAGNOSTIC_FILE = join(root, "events.jsonl");
  const result = emitDiagnosticIncident("chatgpt_tela_codex", "web_delegation_failed", {
    operation_fingerprint: fp("job-1"), failure_class: "unknown", failure_stage: "turn_observe",
    next_action: "reconcile_exact_turn", thread_linked: true, turn_linked: true,
  });
  expect(result.state).toBe("recorded");
  expect(result.ref).toMatch(/^incident_[0-9a-f-]{36}$/);
  const incident = readDiagnosticIncident(join(root, "diagnostics"), result.ref!);
  expect(incident).toMatchObject({ ref: result.ref, failure: {
    stage: "web_delegation_failed", operation_fingerprint: fp("job-1"),
    failure_stage: "turn_observe", next_action: "reconcile_exact_turn",
  } });
});
test("same RPC number on different requests does not join unrelated conversations",()=>{
  const operation=fp("target"), request=fp("target-request"), other=fp("other-request");
  const rows=[event("tool_started",{operation_fingerprint:operation,request_fingerprint:request,rpc_fingerprint:fp("1")}),event("tool_settled",{request_fingerprint:other,rpc_fingerprint:fp("1")})];
  const report=analyzeDiagnosticEvents({events:rows,atMs:Date.parse(rows[0]!.ts),operationFingerprint:operation});expect(report.timeline).toHaveLength(1);
});
test("explicit private tool evidence redacts credential fields and never enters structural JSONL",async()=>{
  const root=fixture();process.env.TELA_DIAGNOSTIC_FILE=join(root,"events.jsonl");setPrivateDiagnosticCapture(join(root,"diagnostics"),1);
  await withDiagnosticContext({request_fingerprint:fp("private-request")},()=>traceDiagnosticToolCall("read",{token:"sensitive-token",text:"private prompt"}, {},async()=>({text:"private result",password:"sensitive-password"})));
  const privateFiles=readdirSync(join(root,"diagnostics","private")).filter(name=>name.endsWith(".json")&&!name.endsWith(".meta.json"));expect(privateFiles).toHaveLength(2);
  const privateText=privateFiles.map(name=>readFileSync(join(root,"diagnostics","private",name),"utf8")).join();
  expect(privateText).toContain("private prompt");expect(privateText).not.toContain("sensitive-token");expect(privateText).not.toContain("sensitive-password");
  const structural=readFileSync(join(root,"events.jsonl"),"utf8");expect(structural).not.toContain("private prompt");expect(structural).not.toContain("private result");
});
test("common analysis distinguishes isolated test-origin evidence from runtime incidents",()=>{
  const root=fixture();const file=join(root,"events.jsonl");writeFileSync(file,[event("turn_failed",{environment:"test"}),event("turn_completed",{environment:"runtime"})].map(row=>JSON.stringify(row)).join("\n")+"\n");
  const result=readDiagnosticSources([file]);expect(result.events).toHaveLength(1);expect(result.excludedTestEvents).toBe(1);expect(result.events[0]?.stage).toBe("turn_completed");
});

test("model selection proof keeps only pseudonymous identity and finite effort categories", () => {
  const row = event("web_model_selected", { provider_kind:"web", effort:"xhigh", family_fingerprint:fp("private-model-label"), family_readback_proven:true, effort_readback_proven:true, model:"private-model-label" });
  expect(row).toMatchObject({provider_kind:"web",effort:"xhigh",family_readback_proven:true,effort_readback_proven:true});
  expect(row.family_fingerprint).toBe(fp("private-model-label"));expect(JSON.stringify(row)).not.toContain("private-model-label");
  expect(event("web_model_selected",{effort:"private_value"}).effort).toBeUndefined();
});


test("byte-bounded source reads preserve early evidence across more than 24 files", () => {
  const root = fixture();
  const paths = Array.from({ length: 30 }, (_, index) => {
    const file = join(root, `source-${index}.jsonl`);
    writeFileSync(file, JSON.stringify(event("tool_started", { index })) + "\n");
    return file;
  });
  const read = readDiagnosticSources(paths);
  expect(read.events).toHaveLength(30);
  expect(read.coverage).toHaveLength(30);
  expect(read.byteLimitReached).toBe(false);
});


test("source coverage reports unavailable reasons", () => { const root=fixture(); const missing=join(root,"missing.jsonl"); const result=readDiagnosticSources([missing]); expect(result.coverage[0]).toMatchObject({source:0,state:"unavailable",reason:"missing"}); expect(result.events).toHaveLength(0); });
test("private retention still expires old artifacts and enforces the total byte budget", () => {
  const root = fixture(); setPrivateDiagnosticCapture(root, "until-disabled");
  const old = writePrivateDiagnosticArtifact(root, { kind: "html", bytes: Buffer.from("old evidence"), operationFingerprint: fp("old") });
  const expired = new Date(Date.now() - 8 * 86400000);
  for (const suffix of [".html", ".meta.json"]) utimesSync(join(root, "private", `${old}${suffix}`), expired, expired);
  const bytes = Buffer.alloc(DIAGNOSTIC_LIMITS.privateFileBytes, 1);
  for (let n = 0; n < 9; n++) writePrivateDiagnosticArtifact(root, { kind: "json", bytes, operationFingerprint: fp(`size-${n}`) });
  const names = readdirSync(join(root, "private"));
  expect(names).not.toContain(`${old}.html`);
  const retainedBytes = names.reduce((sum, name) => sum + readFileSync(join(root, "private", name)).length, 0);
  expect(retainedBytes).toBeLessThanOrEqual(DIAGNOSTIC_LIMITS.privateBytes);
});


test("a burst of more than 32 distinct failures keeps every canonical incident within the byte budget", async () => {
  const root = fixture(), before = process.env.TELA_DIAGNOSTIC_FILE;
  process.env.TELA_DIAGNOSTIC_FILE = join(root, "events.jsonl");
  try {
    for (let index = 0; index < 40; index++) withDiagnosticContext({ scope_fingerprint: fp(`burst-${index}`) }, () =>
      emitDiagnosticEvent("chatgpt_tela_work", "burst_failed", { reason_class: "input_rejected" }));
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(listDiagnosticIncidents(join(root, "diagnostics"))).toHaveLength(40);
  } finally {
    if (before === undefined) delete process.env.TELA_DIAGNOSTIC_FILE;
    else process.env.TELA_DIAGNOSTIC_FILE = before;
  }
});

test("log retention keeps many small segments and shares bytes across services", () => {
  const root=fixture(), current=join(root,"gateway.diagnostics.jsonl"), now=Date.now();
  writeFileSync(current,"active");
  for(let i=0;i<DIAGNOSTIC_LIMITS.logSegments+1;i++) writeFileSync(`${current}.${now}-${i.toString(16)}`,"small");
  const expired=`${current}.0`;writeFileSync(expired,"expired");utimesSync(expired,new Date(now-31*86400000),new Date(now-31*86400000));
  const unrelated=join(root,"personal.txt");writeFileSync(unrelated,"preserve");
  pruneDiagnosticLogs(current,now);
  expect(diagnosticLogPaths(current).length).toBe(DIAGNOSTIC_LIMITS.logSegments+1);
  expect(readdirSync(root)).not.toContain("gateway.diagnostics.jsonl.0");
  // An archive from another service competes for the same directory byte budget.
  const large=join(root,`chat.diagnostics.jsonl.${now}-abc`);
  writeFileSync(large,Buffer.alloc(DIAGNOSTIC_LIMITS.logBytes));
  utimesSync(large,new Date(now-1000),new Date(now-1000));
  pruneDiagnosticLogs(current,now);
  expect(readdirSync(root)).not.toContain(large.split("/").at(-1)!);
  expect(readFileSync(current,"utf8")).toBe("active");
  expect(readFileSync(unrelated,"utf8")).toBe("preserve");
});


test("one long browser operation expires old artifact pairs without erasing its latest evidence", () => {
  const root=fixture();setPrivateDiagnosticCapture(root,"until-disabled");
  const bytes=Buffer.alloc(DIAGNOSTIC_LIMITS.privateFileBytes,1);
  const operationFingerprint=fp("one-long-browser-operation"), refs:string[]=[];
  for(let index=0;index<7;index++){
    const ref=writePrivateDiagnosticArtifact(root,{kind:"html",bytes,operationFingerprint,evidenceClass:"failure"})!;
    expect(ref).toBeDefined();refs.push(ref);
    const earlier=new Date(Date.now()-(8-index)*1000);
    for(const suffix of [".html",".meta.json"])utimesSync(join(root,"private",ref+suffix),earlier,earlier);
  }
  const latest=writePrivateDiagnosticArtifact(root,{kind:"html",bytes,operationFingerprint,evidenceClass:"failure"});
  expect(latest).toBeDefined();
  const names=readdirSync(join(root,"private"));
  expect(names).toContain(`${latest}.html`);expect(names).toContain(`${latest}.meta.json`);
  expect(names).not.toContain(`${refs[0]}.html`);expect(names).not.toContain(`${refs[0]}.meta.json`);
  expect(names.reduce((sum,name)=>sum+readFileSync(join(root,"private",name)).byteLength,0)).toBeLessThanOrEqual(DIAGNOSTIC_LIMITS.privateBytes);
});

test("author mismatch structure retains only closed first-character classes and counts", () => {
  const fields = { ownership_reason: "author_mismatch", author_body_length: 21, author_space_count: 2,
    author_format_count: 1, author_expected_name_length: 8, author_expected_question_length: 12, author_question_suffix: true };
  for (const kind of ["at", "letter", "digit", "space", "format", "other"]) {
    expect(event("web_history_mutation_unproven", { ...fields, author_first_kind: kind, author_body: "PRIVATE_BODY", connector_name: "PRIVATE_NAME" }))
      .toMatchObject({ ...fields, author_first_kind: kind });
  }
  for (const invalid of ["private_name", "A", 1, true, null]) {
    expect(event("web_history_cleanup_unproven", { ...fields, author_first_kind: invalid })).not.toHaveProperty("author_first_kind");
  }
  const path = join(fixture(), "events.jsonl");
  writeFileSync(path, JSON.stringify({ ts: new Date().toISOString(), event: "chatgpt_tela_work",
    stage: "web_history_cleanup_unproven", ...fields, author_first_kind: "format", author_body: "PRIVATE_BODY", connector_name: "PRIVATE_NAME" }) + "\n");
  const stored = readDiagnosticTail(path).events[0]!;
  expect(stored).toMatchObject({ ...fields, author_first_kind: "format" });
  expect(JSON.stringify(stored)).not.toContain("PRIVATE_");
});

test("web history title diagnostics retain only closed vocabularies, counts, and fingerprints without leaking text or IDs", () => {
  const convFp = fp("chatgpt:55555555-1111-4111-8111-111111111111");
  const reqFp = fp("synthetic-history-request");
  const validFields = {
    request_fingerprint: reqFp,
    conversation_fingerprint: convFp,
    action: "rename",
    phase: "trigger",
    reason_class: "timeout",
    editor_match: "whitespace",
    target_state: "moved",
    editor_mode: "dialog",
    verification_scope: "immediate_dom_readback",
    prefix_state: "present",
    observation_context: "follow_up_reopen",
    settle_outcome: "deadline_fallback",
    provisional_kind: "both",
    trigger_state: "trigger_occluded_external",
    skip_reason: "ownership_not_created",
    hover_dispatched: true,
    link_count: 1,
    visible_trigger_count: 1,
    title_length: 42,
  };
  const projected = event("web_history_mutation_unproven", {
    ...validFields,
    raw_title: "SECRET_TITLE",
    url: "https://chatgpt.com/c/55555555-1111-4111-8111-111111111111",
    prompt: "SECRET_PROMPT",
    account_id: "owner@example.com",
  });
  expect(event("web_history_rename_skipped", { skip_reason: "unresolved_turn" })).toMatchObject({
    skip_reason: "unresolved_turn",
  });
  expect(projected).toMatchObject(validFields);
  expect(JSON.stringify(projected)).not.toContain("SECRET_");
  expect(JSON.stringify(projected)).not.toContain("55555555");
  expect(JSON.stringify(projected)).not.toContain("owner@example.com");

  // Mixed-case exception names and arbitrary strings must not survive structural projection.
  const invalid = event("web_history_mutation_unproven", {
    reason_class: "TimeoutError",
    trigger_state: "custom_dom_selector",
    skip_reason: "arbitrary_text",
    verification_scope: "persisted_forever",
    prefix_state: "[Tela Agent] raw title",
    settle_outcome: "waited_5s",
    provisional_kind: "prompt_text",
    observation_context: "background_timer",
    editor_mode: "custom",
    editor_match: "raw",
    target_state: "gone",
  });
  for (const key of [
    "reason_class", "trigger_state", "skip_reason", "verification_scope", "prefix_state",
    "settle_outcome", "provisional_kind", "observation_context", "editor_mode", "editor_match", "target_state",
  ]) {
    expect(invalid).not.toHaveProperty(key);
  }
});
