import { summarizeTurnDiagnostics } from "./diagnostic-turn-summary";
import { structuralDiagnosticEvent, type StructuralDiagnosticEvent } from "./diagnostic-store";

const FP = /^[a-f0-9]{24}$/;
const MODES = new Set(["full", "checkpoint-delta", "retained-delta"]);
const REQUEST_BOUNDARIES = new Set([
  "native_cycle_observation_started", "native_steering_cycle_started", "web_turn_plan",
  "web_send_activation_started", "web_turn_identity_accepted", "context_checkpoint_provider_invoked",
  "checkpoint_operation_observed", "native_outcome_committed", "native_cycle_summary",
  "provider_input_response_committed", "provider_input_response_completed",
  "native_predecessor_terminal_observed", "web_authorized_successor_wait", "web_successor_admission_rejected",
  "web_host_interruption_confirmed", "web_host_interruption_not_confirmed",
  "web_stop_click_dispatched", "web_owned_stop", "web_manual_stop_observed",
]);
const BROWSER_CYCLE_END_STAGES = new Set([
  "web_turn_failed", "native_execution_failed", "native_outcome_committed",
  "native_turn_retired", "native_cycle_summary",
  "provider_input_response_completed", "provider_input_response_failed",
]);
const fp = (v: unknown): string | undefined => typeof v === "string" && FP.test(v) ? v : undefined;
const count = (v: unknown): number | undefined => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
const SAFE_RECONSTRUCTION_REASONS = new Set(["route_changed", "input_head_missing", "protected_answer_boundary",
  "ambiguous_answer_boundary", "events_after_answer", "answer_boundary_missing", "answer_changed",
  "empty_suffix", "active_request_missing", "suffix_budget", "pressure_unavailable"]);

/** On-demand, bounded evidence projection. Never reads history, private artifacts, or sends a model call. */
export function summarizeContextContinuity(input: { events: readonly StructuralDiagnosticEvent[]; scope?: string; atMs: number }) {
  if (!Number.isFinite(input.atMs) || (input.scope !== undefined && !FP.test(input.scope))) throw Error("invalid context report selection");
  const rows = input.events.flatMap(row => {
    const safe = structuralDiagnosticEvent(row); return safe && safe.environment !== "test" && Date.parse(safe.ts) <= input.atMs ? [safe] : [];
  }).sort((a, b) => a.ts.localeCompare(b.ts));
  const requests = new Map<string, Set<string>>();
  const operations = new Map<string, Set<string>>();
  const browserLeases = new Map<string, Set<string>>();
  const leasePlans = new Map<string, { key: string; at: string; endAt?: string; request: string; operation?: string }[]>();
  for (const row of rows) {
    const scope = fp(row.scope_fingerprint), turn = fp(row.turn_fingerprint), request = fp(row.request_fingerprint);
    if (row.stage === "renderer_surface_bound" && scope && fp(row.surface_fingerprint) && fp(row.lease_fingerprint)) {
      const id = `${row.surface_fingerprint}`;
      const owners = browserLeases.get(id) ?? new Set<string>();
      owners.add(`${scope}:${row.lease_fingerprint}`);
      browserLeases.set(id, owners);
    }
    if (!scope || !turn) continue;
    if (request) { const owners = requests.get(request) ?? new Set<string>(); owners.add(`${scope}:${turn}`); requests.set(request, owners); }
    const operation = fp(row.operation_fingerprint);
    if (operation) { const owners=operations.get(operation)??new Set<string>(); owners.add(`${scope}:${turn}`);operations.set(operation,owners); }
  }
  for (const row of rows) {
    if (row.stage !== "web_turn_plan") continue;
    const scope = fp(row.scope_fingerprint), turn = fp(row.turn_fingerprint);
    const lease = fp(row.lease_fingerprint), request = fp(row.request_fingerprint);
    if (!scope || !turn || !lease || !request) continue;
    const endAt = rows.filter(candidate => candidate.request_fingerprint === request
      && BROWSER_CYCLE_END_STAGES.has(candidate.stage) && candidate.ts >= row.ts)
      .map(candidate => candidate.ts).sort()[0];
    const id = `${scope}:${lease}`;
    const plans = leasePlans.get(id) ?? [];
    const operation = fp(row.operation_fingerprint);
    plans.push({ key: `${scope}:${turn}`, at: row.ts, ...(endAt ? { endAt } : {}), request, ...(operation ? { operation } : {}) });
    leasePlans.set(id, plans);
  }
  const turns = new Map<string, any>();
  const attributedRows = new Map<string, StructuralDiagnosticEvent[]>();
  const priorSettled = new Map<string, any>();
  const stages = new Map<string, Set<string>>();
  const pendingPlans = new Map<string, any>();
  let unattributedOperationEvents=0,conflictingLinks=0;
  let unattributedEvents = 0, omittedTurns = 0, planLimitReached = false, disconnectLimitReached = false;
  for (const row of rows) {
    const directScope = fp(row.scope_fingerprint), directTurn = fp(row.turn_fingerprint);
    const linked = fp(row.request_fingerprint) ? requests.get(String(row.request_fingerprint)) : undefined;
    const operationLinked = fp(row.operation_fingerprint) ? operations.get(String(row.operation_fingerprint)) : undefined;
    const requestOwner = linked?.size===1?[...linked][0]:undefined;
    const operationOwner = operationLinked?.size===1?[...operationLinked][0]:undefined;
    if(requestOwner&&operationOwner&&requestOwner!==operationOwner)conflictingLinks++;
    const inferred = requestOwner&&operationOwner&&requestOwner!==operationOwner ? undefined : requestOwner??operationOwner;
    let key = directScope && directTurn ? `${directScope}:${directTurn}` : inferred;
    const surface = fp(row.surface_fingerprint);
    if (!key && row.event === "chatgpt_tela_browser" && surface) {
      const lease = fp(row.lease_fingerprint);
      const owners = [...(browserLeases.get(surface) ?? [])].filter(owner =>
        !lease || owner.endsWith(`:${lease}`));
      const scopes = new Set(owners.map(owner => owner.slice(0, 24)));
      const candidates = (scopes.size === 1 ? owners : []).flatMap(owner => leasePlans.get(owner) ?? []);
      const active = candidates
        .filter(plan => plan.at <= row.ts && plan.endAt !== undefined && row.ts <= plan.endAt);
      if (active.length === 1) key = active[0]!.key;
    }
    if (!key) { if(fp(row.operation_fingerprint)&&/^(mcp_native_result_projected|tool_settled)$/.test(row.stage))unattributedOperationEvents++; if (/checkpoint|web_turn_plan|http_transport_closed/.test(row.stage)) unattributedEvents++; continue; }
    const [scope, turn] = key.split(":");
    if (input.scope && scope !== input.scope) continue;
    let state = turns.get(key);
    if (!state) {
      if (turns.size >= 64) { omittedTurns++; continue; }
      state = { scopeFingerprint: scope, turnFingerprint: turn, firstObservedAt: row.ts, lastObservedAt: row.ts,
        checkpoint: { started: 0, completed: 0, reused: 0, failed: 0, locallyClosed: 0, observedModelDurationMs: 0 },
        plans: [], disconnects: [], browserNetworkFailures: [], responseObservers: 0, outcome: "not_observed", semanticRecall: "not_evaluated" };
      turns.set(key, state);
    }
    const attributed=attributedRows.get(key)??[];attributed.push(row);attributedRows.set(key,attributed);
    state.lastObservedAt = row.ts;
    if (row.event === "chatgpt_tela_browser" && row.stage === "renderer_request_failed") {
      state.browserNetworkFailures.push({ at: row.ts, requestFingerprint: fp(row.network_request_fingerprint),
        response: row.browser_response, requestRole: row.request_role, failureClass: row.failure_class,
        httpStatus: count(row.http_status), surfaceCorrelated: row.surface_correlated === true,
        attribution: "surface_lease_and_active_plan" });
    }
    if (row.stage === "native_cycle_observation_started" || row.stage === "native_steering_cycle_started") state.outcome="not_observed";
    if (row.stage === "native_response_observer_started") state.responseObservers++;
    if (row.stage === "native_visible_prefix_checkpoint_started") {
      state.checkpoint.firstStartedAt ??= row.ts;
      state.checkpoint.sourceBytes = count(row.source_bytes);
      state.checkpoint.fragments = count(row.fragment_count);
      state.checkpoint.sourceFingerprint = fp(row.source_fingerprint);
    }
    if (row.stage === "native_checkpoint_model_started") {
      const identity = fp(row.stage_fingerprint);
      const seen = stages.get(key) ?? new Set<string>();
      if (!identity || !seen.has(identity)) { state.checkpoint.started++; if (identity) seen.add(identity); }
      stages.set(key, seen);
      state.checkpoint.lastPhase = row.phase === "fragment" || row.phase === "merge" ? row.phase : "unknown";
      state.checkpoint.lastStageIndex = count(row.stage_index);
    }
    if (row.stage === "native_visible_prefix_stage_settled") {
      if (row.outcome === "completed") state.checkpoint.completed++;
      if (row.outcome === "reused") state.checkpoint.reused++;
      state.checkpoint.observedModelDurationMs += count(row.duration_ms) ?? 0;
    }
    if (row.stage === "native_checkpoint_model_failed") state.checkpoint.failed++;
    if (row.stage === "native_checkpoint_stage_closed") state.checkpoint.locallyClosed++;
    if (row.stage === "http_transport_closed" && state.disconnects.length >= 16) disconnectLimitReached = true;
    if (row.stage === "web_turn_plan" && state.plans.length >= 128) planLimitReached = true;
    if (row.stage === "http_transport_closed" && state.disconnects.length < 16) state.disconnects.push({
      at: row.ts, idleSinceLocalWriteMs: count(row.last_socket_write_age_ms), localWriteCount: count(row.socket_write_count),
      localWriteBytes: count(row.socket_write_bytes), delivery: "socket_write_only",
    });
    if (row.stage === "web_turn_plan" && state.plans.length < 128) {
      const previous = priorSettled.get(scope!);
      const mode = MODES.has(String(row.context_mode)) ? row.context_mode : "unknown";
      const lease = fp(row.lease_fingerprint), epoch = fp(row.epoch_fingerprint), base = fp(row.base_revision_fingerprint);
      const retainedInputHead = fp(row.retained_input_head_fingerprint);
      const generation = count(row.document_generation);
      const previousHead = previous?.commitHeadRevisionFingerprint ?? previous?.headRevisionFingerprint;
      const comparable = previous?.leaseFingerprint && previous?.epochFingerprint && previousHead
        && previous.documentGeneration !== undefined && lease && epoch && base && retainedInputHead && generation !== undefined
        && previous.profileFingerprint === fp(row.profile_fingerprint)
        && previous.instanceFingerprint === fp(row.instance_fingerprint);
      const link = mode !== "retained-delta" ? "reconstructed" : !comparable ? "incomplete_evidence"
        : lease === previous.leaseFingerprint && epoch === previous.epochFingerprint
          && generation === previous.documentGeneration && retainedInputHead === previousHead
          ? "verified_local_link" : "unmatched_local_link";
      const plan = { at: row.ts, requestFingerprint: fp(row.request_fingerprint),
        operationFingerprint: fp(row.operation_fingerprint), mode, retentionLink: link,
        predecessorLinked: link === "verified_local_link" && !!previous?.requestFingerprint && !!previous?.operationFingerprint
          && requests.get(previous.requestFingerprint)?.size === 1 && operations.get(previous.operationFingerprint)?.size === 1
          && !!previous.profileFingerprint && !!previous.instanceFingerprint,
        profileFingerprint: fp(row.profile_fingerprint), instanceFingerprint: fp(row.instance_fingerprint),
        modelFingerprint: fp(row.model_fingerprint), effort: row.effort,
        diagnosticSchemaVersion: count(row.schema_version), continuityEvidenceVersion: count(row.continuity_evidence_version),
        productVersionFingerprint: fp(row.product_version_fingerprint),
        routeKind: row.route_kind === "native_owned" || row.route_kind === "supplied" ? row.route_kind : undefined,
        operatingLimitEstimate: count(row.operating_limit_estimate), hardWindowEstimate: count(row.hard_window_estimate),
        retainedSurface: row.retained_surface === true, physicalRollover: typeof row.physical_rollover === "boolean" ? row.physical_rollover : undefined,
        preparationCalls: count(row.preparation_model_calls),
        preparationCallLimit: count(row.preparation_call_limit),
        projectedAuthorityBytes: count(row.projected_authority_bytes) ?? count(row.seed_authority_bytes),
        unchangedAuthorityBytes: count(row.unchanged_authority_bytes),
        retainedPrefixRetransferCount: count(row.retained_prefix_retransfer_count),
        retainedPrefixRetransferBytes: count(row.retained_prefix_retransfer_bytes),
        repeatedRevisionCount: count(row.repeated_revision_count), repeatedRevisionBytes: count(row.repeated_revision_bytes),
        leaseFingerprint: lease, epochFingerprint: epoch,
        documentGeneration: generation, headRevisionFingerprint: fp(row.head_revision_fingerprint),
        commitHeadRevisionFingerprint: fp(row.commit_head_revision_fingerprint),
        baseRevisionFingerprint: base, checkpointFingerprint: fp(row.checkpoint_fingerprint), checkpointCount: count(row.checkpoint_count),
        retainedInputHeadFingerprint: retainedInputHead,
        physicalRevisionCount: count(row.physical_revision_count),
        logicalTokenEstimate: count(row.logical_estimate), transferTokenEstimate: count(row.transfer_estimate),
        logicalRevisionCount: count(row.logical_revision_count),
        requestCheckpointReused: typeof row.request_checkpoint_reused === "boolean" ? row.request_checkpoint_reused : undefined,
        historyCheckpointReused: typeof row.history_checkpoint_reused === "boolean" ? row.history_checkpoint_reused : undefined,
        requestCheckpointProduced: typeof row.request_checkpoint_produced === "boolean" ? row.request_checkpoint_produced : undefined,
        checkpointCandidateCount: count(row.checkpoint_candidate_count),
        seedCost: {
          targetEstimate: count(row.fresh_seed_target),
          exceedsTarget: typeof row.fresh_seed_exceeds_target === "boolean" ? row.fresh_seed_exceeds_target : undefined,
          exceedsRollover: typeof row.fresh_seed_exceeds_rollover === "boolean" ? row.fresh_seed_exceeds_rollover : undefined,
          priorSettlementPresent: typeof row.prior_settlement_present === "boolean" ? row.prior_settlement_present : undefined,
          authorityBytes: count(row.seed_authority_bytes), userBytes: count(row.seed_user_bytes),
          checkpointBytes: count(row.seed_checkpoint_bytes), protectedToolBytes: count(row.seed_protected_tool_bytes), otherBytes: count(row.seed_other_bytes),
        },
        projectionOmittedAssistant: count(row.projection_omitted_assistant),
        projectionOmittedToolResults: count(row.projection_omitted_tool_results),
        projectionTruncatedAssistant: count(row.projection_truncated_assistant),
        projectionTruncatedToolResults: count(row.projection_truncated_tool_results),
        activeRequestInline: typeof row.active_request_inline === "boolean" ? row.active_request_inline : undefined,
        checkpointReusedFromPriorSettledPlan: previous?.checkpointFingerprint && fp(row.checkpoint_fingerprint)
          ? previous.checkpointFingerprint === row.checkpoint_fingerprint : undefined,
        preparationElapsedMs: state.checkpoint.firstStartedAt ? Math.max(0, Date.parse(row.ts) - Date.parse(state.checkpoint.firstStartedAt)) : undefined,
        settlement: "not_observed" };
      state.plans.push(plan);
      if (fp(row.operation_fingerprint)) pendingPlans.set(`${key}:${row.operation_fingerprint}:${fp(row.request_fingerprint) ?? ""}`, plan);
    }
    if (row.stage === "web_context_settled" && row.status === "completed") {
      const plan = pendingPlans.get(`${key}:${row.operation_fingerprint}:${fp(row.request_fingerprint) ?? ""}`);
      const commitHead = plan?.commitHeadRevisionFingerprint ?? plan?.headRevisionFingerprint;
      if (commitHead && commitHead === fp(row.head_revision_fingerprint)
        && plan.leaseFingerprint && plan.epochFingerprint
        && plan.leaseFingerprint === fp(row.lease_fingerprint) && plan.epochFingerprint === fp(row.epoch_fingerprint)
        && plan.documentGeneration !== undefined && plan.documentGeneration === count(row.document_generation)) {
        plan.settlement = "locally_committed";
        plan.residentUsageEstimate = count(row.resident_usage_estimate);
        priorSettled.set(scope!, plan);
      }
    }
    if (row.stage === "native_outcome_committed" && row.outcome === "final") state.outcome = "local_final_committed";
    if (row.stage === "native_turn_retired" && state.outcome !== "local_final_committed") state.outcome = "retired_without_observed_final";
  }
  for (const [key,state] of turns) {
    const observations=attributedRows.get(key)??[];
    // Count exact task sends only. Checkpoint sends and uncertain cross-cycle
    // correlation never become evidence of this plan's transfer or delivery.
    for (const plan of state.plans) {
      plan.classification = "unknown";
      plan.classificationReason = "missing_or_ambiguous_request_link";
      plan.settledCase = false;
      if (!plan.operationFingerprint || !plan.requestFingerprint) continue;
      if (requests.get(plan.requestFingerprint)?.size !== 1 || operations.get(plan.operationFingerprint)?.size !== 1) continue;
      const requestRows = observations.filter(row => row.request_fingerprint === plan.requestFingerprint);
      const owned = requestRows.filter(row => row.operation_fingerprint === plan.operationFingerprint && row.ts >= plan.at);
      const sends = owned.filter(row => row.stage === "web_send_activation_started");
      const accepted = owned.filter(row => row.stage === "web_turn_identity_accepted"
        && fp(row.lease_fingerprint) === plan.leaseFingerprint
        && plan.leaseFingerprint !== undefined
        && (row.epoch_fingerprint === undefined || fp(row.epoch_fingerprint) === plan.epochFingerprint)
        && count(row.document_generation) === plan.documentGeneration
        && plan.documentGeneration !== undefined);
      const decision = requestRows.filter(row => row.stage === "web_retained_context_decision" && row.ts <= plan.at).at(-1);
      const taskPlans = state.plans.filter((candidate: any) => candidate.requestFingerprint === plan.requestFingerprint
        && candidate.operationFingerprint && operations.get(candidate.operationFingerprint)?.size === 1);
      const followsTaskPlan = (row: StructuralDiagnosticEvent) => taskPlans.some((candidate: any) =>
        row.operation_fingerprint === candidate.operationFingerprint && row.ts >= candidate.at);
      const requestTaskSends = requestRows.filter(row => row.stage === "web_send_activation_started" && row.phase === "turn" && followsTaskPlan(row));
      const requestAcceptances = requestRows.filter(row => row.stage === "web_turn_identity_accepted" && followsTaskPlan(row));
      // Preparation runs before the task plan, under a separate operation ID.
      // Count only accepted provider invocations joined to this exact request.
      const invoked = new Set(requestRows.filter(row => row.stage === "context_checkpoint_provider_invoked")
        .map(row => fp(row.operation_fingerprint)).filter(operation => operation && operations.get(operation)?.size === 1));
      const prepared = new Set(requestRows.filter(row => row.stage === "checkpoint_operation_observed" && row.submission_accepted === true
        && invoked.has(fp(row.operation_fingerprint))).map(row => row.operation_fingerprint));
      plan.observedPreparationCalls = prepared.size || undefined;
      plan.preparationCallsAtDecision = count(decision?.preparation_model_calls);
      const afterDecisionPreparation = decision && requestRows.some(row => row.stage === "context_checkpoint_provider_invoked"
        && row.ts > decision.ts && prepared.has(row.operation_fingerprint));
      plan.observedSendCount = sends.length;
      plan.observedAcceptanceCount = accepted.length;
      if (sends.length && sends.every(row => count(row.composer_wire_bytes) !== undefined))
        plan.observedComposerBytes = sends.reduce((sum, row) => sum + Number(row.composer_wire_bytes), 0);
      plan.suppliedFinalCommitted = owned.some(row => row.stage === "provider_input_response_committed" && row.outcome === "final");
      plan.nativeFinalCommitted = owned.some(row => row.stage === "native_outcome_committed" && row.outcome === "final");
      plan.webFinalReceived = owned.some(row => row.stage === "provider_input_response_completed" || row.stage === "web_answer_received");
      plan.retentionReason = decision?.reason_class;
      plan.reuseEligible = typeof decision?.reuse_eligible === "boolean" ? decision.reuse_eligible : undefined;
      plan.pressureEstimate = count(decision?.epoch_input_estimate);
      plan.pressureLimit = count(decision?.epoch_rollover_limit);
      const exactTaskSends = sends.filter(row => row.phase === "turn");
      const priorPresent = decision?.prior_settlement_present === true;
      plan.taskSendCount = exactTaskSends.length;
      plan.settledCase = exactTaskSends.length === 1 && accepted.length === 1 && plan.settlement === "locally_committed"
        && (plan.suppliedFinalCommitted || plan.nativeFinalCommitted);
      const withinPreparationBudget = plan.preparationCallLimit === undefined || plan.preparationCalls === undefined
        || plan.preparationCalls <= plan.preparationCallLimit;
      const redundantPreparation = decision?.reuse_eligible === true && (
        afterDecisionPreparation || plan.preparationCallsAtDecision !== undefined && plan.preparationCalls !== undefined
        && plan.preparationCalls > plan.preparationCallsAtDecision);
      const pressureProven = decision?.reason_class === "physical_pressure" && plan.physicalRollover
        && plan.pressureEstimate !== undefined && plan.pressureLimit !== undefined && plan.pressureEstimate >= plan.pressureLimit;
      // These are local transport/invariant classifications, not semantic
      // recall, billed usage, or an assertion that the official UI saved a final.
      if (requestTaskSends.length > 1 || requestAcceptances.length > 1) {
        plan.classification = "confirmed_invariant_violation";
        plan.classificationReason = "repeated_owned_send_or_acceptance";
      } else if (accepted.length === 1 && exactTaskSends.length === 1 && (plan.repeatedRevisionCount > 0
        || plan.mode === "retained-delta" && plan.retainedPrefixRetransferCount > 0)) {
        plan.classification = "confirmed_invariant_violation";
        plan.classificationReason = "repeated_revision_transfer";
      } else if (!withinPreparationBudget || plan.preparationCallLimit !== undefined && prepared.size > plan.preparationCallLimit || redundantPreparation) {
        plan.classification = "confirmed_invariant_violation";
        plan.classificationReason = "redundant_preparation_call";
      } else if (!plan.settledCase) {
        plan.classificationReason = "missing_send_acceptance_or_settlement";
      } else if (plan.mode === "retained-delta" && plan.retainedSurface && plan.retentionLink === "verified_local_link"
        && plan.predecessorLinked && priorPresent && decision?.reuse_eligible === true && decision.reason_class === "retained_match"
        && plan.preparationCalls === 0 && prepared.size === 0 && plan.observedComposerBytes !== undefined
        && plan.logicalTokenEstimate !== undefined && plan.transferTokenEstimate !== undefined
        && plan.continuityEvidenceVersion === 1 && plan.repeatedRevisionCount === 0 && plan.retainedPrefixRetransferCount === 0) {
        plan.classification = "verified_reuse";
        plan.classificationReason = "owned_delta_send_and_final_settlement";
      } else if (plan.mode !== "unknown" && plan.mode !== "retained-delta") {
        if (pressureProven || priorPresent && decision?.reuse_eligible === false && SAFE_RECONSTRUCTION_REASONS.has(String(decision.reason_class))) {
          plan.classification = "justified_reconstruction";
          plan.classificationReason = decision?.reason_class;
        } else if (decision?.reason_class === "no_committed_context" && decision.prior_settlement_present === false) {
          plan.classification = "cold_start_or_unretained";
          plan.classificationReason = "no_committed_context";
        } else if (priorPresent && decision?.reuse_eligible === true && decision.reason_class === "retained_match") {
          plan.classification = "suspected_unexpected_reconstruction";
          plan.classificationReason = decision?.reason_class;
        } else plan.classificationReason = "reconstruction_reason_unproven";
      } else plan.classificationReason = "retained_delta_proof_incomplete";
    }
    state.summary=summarizeTurnDiagnostics(observations);
    state.steeringAdmissions=observations.filter(row=>row.stage==="web_authorized_successor_wait"&&row.reason_class==="stored_steering_input"
      || row.stage==="web_successor_admission_rejected").map(row=>({
      at:row.ts,requestFingerprint:fp(row.request_fingerprint),reason:row.reason_class,
      priorRequestFingerprint:fp(row.prior_request_fingerprint),
      storedSteeringVerified:row.stage==="web_authorized_successor_wait",
      dispatchObserved:state.plans.some((p:any)=>p.requestFingerprint===fp(row.request_fingerprint)
        &&p.requestFingerprint&&p.observedAcceptanceCount===1),
      semanticApplication:"not_evaluated",
    }));
    // Preserve the sparse request/model-dispatch boundaries across multiple cycles of one
    // Native turn. Progress/approval observations are never additional model requests.
    state.requestBoundaries=observations.filter(row=>REQUEST_BOUNDARIES.has(row.stage)).slice(-128).map(row=>({
      at:row.ts,stage:row.stage,requestFingerprint:fp(row.request_fingerprint),
      operationFingerprint:fp(row.operation_fingerprint),
      ...(row.stage==="web_turn_identity_accepted"?{causalReceipt:row.causal_receipt===true}:{}),
      ...(row.stage==="checkpoint_operation_observed"?{submissionAccepted:row.submission_accepted===true}:{}),
      ...(row.stage==="web_owned_stop"?{stopStatus:row.status}:{}),
    }));
    state.retentionDecisions=observations.filter(row=>row.stage==='web_retained_context_decision').map(row=>({
      at:row.ts,requestFingerprint:fp(row.request_fingerprint),reason:row.reason_class,reuseEligible:row.reuse_eligible,priorSettlementPresent:row.prior_settlement_present,
      inputEstimate:count(row.epoch_input_estimate),rolloverLimit:count(row.epoch_rollover_limit),
      boundary: row.retained_revision_count === undefined ? undefined : {
        revisionCount:count(row.retained_revision_count),headMatched:row.retained_input_head_found,
        inputHeadFingerprint:fp(row.retained_input_head_fingerprint),headIndex:count(row.retained_input_head_index),
        tailCount:count(row.retained_tail_count),scannedCount:count(row.retained_scanned_count),
        assistantCount:count(row.retained_assistant_count),assistantIndex:count(row.retained_assistant_index),
        secondAssistantIndex:count(row.retained_second_assistant_index),answerMatches:row.retained_answer_matches,
        stopKind:row.retained_stop_kind,stopIndex:count(row.retained_stop_index),lastKind:row.retained_last_kind,
        activeKind:row.retained_active_kind,activeIndex:count(row.retained_active_index),
      },
    }));
    const latestPlan=state.plans.at(-1);
    state.summary.context.retentionLink=latestPlan?.retentionLink??"incomplete_evidence";
    state.summary.context.seedCost=latestPlan?.seedCost;
    if (latestPlan?.seedCost.exceedsRollover === true) state.summary.warnings.push("fresh_seed_exceeds_rollover");
    state.summary.context.projection=latestPlan?{
      omittedAssistant:latestPlan.projectionOmittedAssistant,omittedToolResults:latestPlan.projectionOmittedToolResults,
      truncatedAssistant:latestPlan.projectionTruncatedAssistant,truncatedToolResults:latestPlan.projectionTruncatedToolResults,
    }:undefined;
    state.cycleReceipts=observations.filter(row=>row.stage==="native_cycle_summary"&&row.contract_version===1).slice(-16).map(row=>({
      at:row.ts,requestFingerprint:fp(row.request_fingerprint),operationFingerprint:fp(row.operation_fingerprint),
      state:row.state,firstFailure:row.first_reason_class??row.reason_class,localFinalCommitted:row.local_final_committed===true,complete:row.summary_complete===true,
      suppliedFinalCommitted:row.supplied_final_committed,webCompletion:row.web_completion_state,
      nativeCompletion:row.native_completion_state,deliveryState:row.delivery_state,
      coverage:"process_local_observation",observedEvents:count(row.observed_event_count),durationMs:count(row.duration_ms),
      webSends:count(row.web_send_count),accepted:count(row.web_accept_count),causal:row.causal_receipt===true,
      toolQueued:count(row.tool_queued_count),toolResults:count(row.tool_result_count),toolReleased:count(row.tool_release_count),
      summaryAttempts:count(row.summary_attempt_count),summaryReuse:count(row.summary_reuse_count),checkpointReused:row.request_checkpoint_reused,
      mode:MODES.has(String(row.context_mode))?row.context_mode:"unknown",
      logicalEstimate:count(row.logical_estimate),transferEstimate:count(row.transfer_estimate),
      composerBytes:row.composer_measured===true?count(row.composer_wire_bytes):undefined,
      taskComposerBytes:row.task_composer_measured===true?count(row.task_composer_wire_bytes):undefined,
      preparationTransferEstimate:row.preparation_measured===true?count(row.preparation_transfer_estimate):undefined,
      preparationModelCalls:row.preparation_measured===true?count(row.preparation_model_call_count):undefined,
      preparationModelDurationMs:count(row.preparation_model_duration_ms),
      protocolBytes:row.protocol_measured===true?count(row.protocol_wire_bytes):undefined,
      contextBytes:row.composer_measured===true?count(row.context_wire_bytes):undefined,
    }));
    const latestCycle=observations.filter(e=>e.stage==="native_cycle_observation_started"||e.stage==="native_steering_cycle_started").at(-1);
    const latestBegin=latestCycle?.ts, latestRequest=fp(latestCycle?.request_fingerprint);
    const finalReceipt=state.cycleReceipts.some((r:any)=>r.localFinalCommitted&&r.state==="completed"&&(!latestBegin||r.at>=latestBegin)
      &&(!latestRequest||r.requestFingerprint===latestRequest));
    state.completionEvidence=state.outcome==="local_final_committed"?"raw_final_event":finalReceipt?"cycle_receipt":"not_observed";
    if(finalReceipt)state.outcome="local_final_committed";
    // A supplied-provider delivery is not a saved Native final. Preserve both
    // boundaries rather than upgrading provider success to host completion.
    state.suppliedCompletionEvidence=observations.some(row=>row.stage==="provider_input_response_committed"
      &&row.outcome==="final"&&(!latestBegin||row.ts>=latestBegin)&&(!latestRequest||row.request_fingerprint===latestRequest))
      ?"provider_commit_event":state.cycleReceipts.some((r:any)=>r.suppliedFinalCommitted===true
        &&(!latestBegin||r.at>=latestBegin)&&(!latestRequest||r.requestFingerprint===latestRequest))
        ?"cycle_receipt":"not_observed";
  }
  return { contractVersion: 3, privacy: "structural-only", generatedAt: new Date(input.atMs).toISOString(),
    tokenAccounting: "local_estimates_only", semanticRecall: "not_evaluated", turns: [...turns.values()],
    evidenceLimits: { eventLimitReached: false, turnLimitReached: omittedTurns > 0, planLimitReached, disconnectLimitReached, unattributedEvents,
      ambiguousRequests: [...requests.values()].filter(v => v.size > 1).length, ambiguousOperations:[...operations.values()].filter(v=>v.size>1).length,unattributedOperationEvents,conflictingLinks },
    limitations: ["Fingerprints correlate evidence, not authenticated account identity.",
      "Missing, clipped or rotated evidence is unknown, not success or context loss.",
      "Reconstruction and repeated file reads do not by themselves prove semantic forgetting.",
      "Token estimates and local continuity links do not prove model recall, exact coverage quality, billed usage or host display."] };
}
