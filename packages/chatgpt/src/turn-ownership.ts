import { diagnosticFingerprint, emitDiagnosticEvent, WebObservationUnproven } from "@tela/core";
import type { ChatGptSurfaceSnapshot, ChatGptTurnObservation } from "./surface";
import { isChatGptProvisionalConversationUrl } from "./session";

/** Exact expected text resolves alternatives only inside a unique logical user boundary.
 * Callers must still prove causal ownership, route and uniqueness; hashes alone grant none.
 */
export function authorFingerprint(turn: ChatGptTurnObservation | undefined, expected: string): string | undefined {
  if (!turn || turn.role !== "user") return undefined;
  if (turn.contentFingerprint !== undefined) return turn.contentFingerprint;
  const roots = turn.userPayloadStructure, candidates = turn.candidateFingerprints;
  return turn.lineageAnchor && turn.userPayloadReason === "ambiguous_author_root"
    && roots?.nestedRoots === true && roots.equivalentRoots === false
    && Number.isSafeInteger(roots.rootCount) && roots.rootCount >= 2 && roots.rootCount <= 64
    && candidates?.length === 2 && candidates[0] !== candidates[1]
    && candidates.filter(value => value === expected).length === 1 ? expected : undefined;
}

/** The single author admission rule for send acceptance and read-only recovery.
 * A presentation match still needs one anchored, structurally owned, complete
 * author candidate. Neither a matching prefix nor a second candidate is proof.
 */
export function matchChatGptAuthor(turn: ChatGptTurnObservation | undefined, proof: {
  readonly questionFingerprint: string; readonly presentationFingerprint?: string | undefined;
  readonly spacedFingerprint?: string | undefined;
  readonly connectorBodyFingerprint?: string | undefined;
}): "exact" | "whitespace" | "presentation" | undefined {
  if (authorFingerprint(turn, proof.questionFingerprint) === proof.questionFingerprint) return "exact";
  if (!turn || turn.role !== "user" || !turn.lineageAnchor) return;
  const roots = turn.userPayloadStructure;
  if (!roots || roots.rootCount < 1 || roots.rootCount > 64) return;
  if (turn.userPayloadReason !== "author_payload" && !(turn.userPayloadReason === "ambiguous_author_root"
    && roots.nestedRoots === true && roots.equivalentRoots === false && roots.rootCount >= 2
    && turn.candidateFingerprints?.length === 2)) return;
  if (proof.spacedFingerprint && turn.spacedFingerprints?.filter(value => value === proof.spacedFingerprint).length === 1)
    return "whitespace";
  if (proof.connectorBodyFingerprint && turn.userPayloadReason === "author_payload"
    && turn.connectorBodyFingerprint === proof.connectorBodyFingerprint)
    return "whitespace";
  if (turn.richPresentation && proof.presentationFingerprint
    && turn.presentationFingerprints?.filter(value => value === proof.presentationFingerprint).length === 1)
    return "presentation";
  return;
}

export interface PendingSteeringProof {
  readonly operationId: string;
  readonly questionFingerprint: string;
  readonly presentationFingerprint?: string;
  readonly spacedFingerprint?: string;
  readonly characters: number;
  readonly uncertain?: boolean;
}

export interface TurnOwnership {
  userTurnKey: string;
  acceptedUserFingerprint: string;
  acceptedPresentationFingerprint?: string;
  acceptedSpacedFingerprint?: string;
  acceptedConnectorBodyFingerprint?: string;
  acceptedLineageAnchor?: string;
  /** A receipt made from an exact composer/send and a unique paired logical turn.
   * This is not authority to ignore later request edits after outside input. */
  causalReceipt?: boolean;
  /** Input fencing proves the original send only through acceptance. Later input
   * requires renewed visible author proof; it does not cancel observation. */
  readonly inputUnchanged?: () => boolean;
  readonly observationInputState?: () => "unchanged" | "pending" | "changed";
  /** Payload-free live state used to correlate accepted lineage with host view/document events. */
  readonly diagnosticBoundary?: () => {
    readonly documentGeneration: number;
    readonly documentRevoked: boolean;
    readonly inputRevision: number;
    readonly inputAvailable: boolean;
    readonly inputRevoked: boolean;
    readonly observationRevision: number;
    readonly observationPending: boolean;
    readonly observationSource: "inspection_input" | "unavailable";
  };
  readonly diagnosticLeaseFingerprint?: string;
  readonly acceptedDocumentGeneration?: number;
  readonly acceptedInputRevision?: number;
  readonly acceptedObservationRevision?: number;
  readonly acceptedObservationSource?: "inspection_input" | "unavailable";
  acceptedUserCharacters?: number;
  /** Privacy-safe request lineage captured when the accepted Web turn was created. */
  readonly diagnosticLineage?: {
    readonly operation_fingerprint: string;
    readonly native_task_fingerprint?: string;
    readonly native_turn_fingerprint?: string;
    readonly web_epoch_fingerprint?: string;
    readonly request_lineage_fingerprint?: string;
    readonly active_request_revision_fingerprint?: string;
    readonly head_revision_fingerprint?: string;
    readonly base_revision_fingerprint?: string;
    readonly context_mode?: "full" | "checkpoint-delta" | "retained-delta";
  };
  conversationRoute: string;
  pendingConversationRoute?: string;
  /** Same-document navigation suspends delivery until the original request is re-proven. */
  navigationSuspended?: boolean;
  baselineUserLineageKeys: ReadonlySet<string>;
  /** Remounted baseline turns may receive new renderer keys; their original
   * document-scoped anchors are never evidence of a new submitted author. */
  baselineLineageAnchors?: ReadonlySet<string>;
  /** Verified queued/network-accepted steering instructions awaiting user-turn materialization. */
  pendingSteerings?: PendingSteeringProof[];
  /** Uncertain post-activation steering instructions for read-only recovery if materialized. */
  uncertainSteerings?: PendingSteeringProof[];
  identityPending?: boolean;
  ownershipWitness?: string;
  ownershipWitnessCount?: number;
}

/** Advance tracked turn ownership from the prior accepted user turn to a proven steered user turn.
 * The prior user turn and its anchor move into baseline so its old assistant answer can never be
 * mistaken for the steered answer, while foreign user turns remain rejected. */
export function promoteSteeringUserTurn(
  tracked: TurnOwnership,
  matchedUser: ChatGptTurnObservation,
  proof: PendingSteeringProof,
  causalReceipt = false,
): void {
  const nextBaselineKeys = new Set(tracked.baselineUserLineageKeys);
  nextBaselineKeys.add(tracked.userTurnKey);
  tracked.baselineUserLineageKeys = nextBaselineKeys;
  if (tracked.acceptedLineageAnchor) {
    const nextBaselineAnchors = new Set(tracked.baselineLineageAnchors);
    nextBaselineAnchors.add(tracked.acceptedLineageAnchor);
    tracked.baselineLineageAnchors = nextBaselineAnchors;
  }
  tracked.userTurnKey = matchedUser.key;
  tracked.acceptedUserFingerprint = proof.questionFingerprint;
  if (proof.presentationFingerprint !== undefined) tracked.acceptedPresentationFingerprint = proof.presentationFingerprint;
  else delete tracked.acceptedPresentationFingerprint;
  if (proof.spacedFingerprint !== undefined) tracked.acceptedSpacedFingerprint = proof.spacedFingerprint;
  else delete tracked.acceptedSpacedFingerprint;
  delete tracked.acceptedConnectorBodyFingerprint;
  tracked.acceptedUserCharacters = proof.characters;
  if (matchedUser.lineageAnchor) tracked.acceptedLineageAnchor = matchedUser.lineageAnchor;
  else delete tracked.acceptedLineageAnchor;
  if (causalReceipt) tracked.causalReceipt = true;
  else delete tracked.causalReceipt;
  delete tracked.ownershipWitness;
  emitDiagnosticEvent("chatgpt_tela_work", "web_turn_steering_promoted", {
    ...(tracked.diagnosticLineage ?? {}),
    operation_id_fingerprint: diagnosticFingerprint(proof.operationId),
    uncertain_recovered: proof.uncertain === true,
    causal_receipt: causalReceipt,
    logical_anchor_present: matchedUser.lineageAnchor !== undefined,
  });
}

export function assistantFor(snapshot: ChatGptSurfaceSnapshot, userTurnKey: string): readonly ChatGptTurnObservation[] {
  return snapshot.turns.filter(turn => turn.role === "assistant" && turn.parentUserTurnKey === userTurnKey);
}

export interface AssistantLineageResolution {
  readonly assistants: readonly ChatGptTurnObservation[];
  readonly ambiguous: boolean;
  readonly identityPending?: boolean;
}

export function baselineUserLineageKeys(snapshot: ChatGptSurfaceSnapshot): ReadonlySet<string> {
  return new Set(snapshot.turns.flatMap(turn => turn.role === "user"
    ? [turn.key]
    : turn.parentUserTurnKey ? [turn.parentUserTurnKey] : []));
}

/**
 * ChatGPT may replace the provisional data-turn-key after server hydration. Keep the accepted
 * provider handle stable, but rebind its renderer key only when exactly one assistant lineage is
 * new relative to the pre-submit baseline. Multiple new lineages are never guessed between.
 */
function observationUnchanged(tracked: TurnOwnership): boolean {
  return tracked.observationInputState ? tracked.observationInputState() === "unchanged" : tracked.inputUnchanged?.() === true;
}
/** Strong receipt for an accepted send in its original live document. */
export function unchangedAcceptedDocument(tracked: TurnOwnership): boolean {
  if (!tracked.causalReceipt || !tracked.acceptedLineageAnchor || tracked.navigationSuspended
    || !observationUnchanged(tracked) || tracked.inputUnchanged?.() !== true) return false;
  try {
    const boundary = tracked.diagnosticBoundary?.();
    return !!boundary && boundary.documentGeneration >= 0
      && boundary.documentGeneration === tracked.acceptedDocumentGeneration
      && !boundary.documentRevoked && !boundary.inputRevoked;
  } catch { return false; }
}
function ownedAuthorFingerprint(turn: ChatGptTurnObservation | undefined, tracked: TurnOwnership): string | undefined {
  // This receipt binds the submitted composer, not a display-text digest. A
  // separately proven viewing gesture does not mutate that request. Unknown
  // or editing input still requires renewed exact author proof and lineage.
  if (tracked.causalReceipt && observationUnchanged(tracked) && turn?.role === "user" && tracked.acceptedLineageAnchor
    && turn.lineageAnchor === tracked.acceptedLineageAnchor) return tracked.acceptedUserFingerprint;
  return matchChatGptAuthor(turn, { questionFingerprint: tracked.acceptedUserFingerprint,
    presentationFingerprint: tracked.acceptedPresentationFingerprint,
    spacedFingerprint: tracked.acceptedSpacedFingerprint, connectorBodyFingerprint: tracked.acceptedConnectorBodyFingerprint })
    ? tracked.acceptedUserFingerprint : authorFingerprint(turn, tracked.acceptedUserFingerprint);
}

function assertTurnOwnership(snapshot: ChatGptSurfaceSnapshot, tracked: TurnOwnership,
  boundary: ReturnType<NonNullable<TurnOwnership["diagnosticBoundary"]>> | undefined): boolean {
  const route = new URL(snapshot.url).origin + new URL(snapshot.url).pathname;
  const expectedRoute = new URL(tracked.conversationRoute);
  const currentRoute = new URL(route);
  if (tracked.navigationSuspended && route !== tracked.conversationRoute) return false;
  // Once a canonical route is owned, another ChatGPT conversation is a viewing
  // detour, not a new authority or an instruction to release the active turn.
  // Real cross-origin/auth navigation and main-document loss still fail closed.
  if (route !== tracked.conversationRoute
    && !isChatGptProvisionalConversationUrl(expectedRoute.href)
    && expectedRoute.pathname !== "/") {
    if (currentRoute.origin !== expectedRoute.origin || (currentRoute.pathname !== "/"
      && !/^\/c\/[^/]+$/.test(currentRoute.pathname))) {
      throw new WebObservationUnproven("conversation_changed", "ChatGPT conversation or account ownership changed during the active Web turn");
    }
    tracked.navigationSuspended = true;
    emitDiagnosticEvent("chatgpt_tela_work", "web_turn_observation_suspended", { reason_class: "different_conversation" });
    return false;
  }
  const users = snapshot.turns.filter(item => item.role === "user" && item.key === tracked.userTurnKey);
  const current = users[0];
  const renderedFingerprint = authorFingerprint(current, tracked.acceptedUserFingerprint);
  const renderedState = !current ? "unmounted" : renderedFingerprint === undefined ? "unavailable"
    : renderedFingerprint === tracked.acceptedUserFingerprint ? "matching" : "changed";
  const ownedFingerprint = ownedAuthorFingerprint(current, tracked);
  const payloadState = !current ? "unmounted" : ownedFingerprint === undefined ? "unavailable"
    : ownedFingerprint === tracked.acceptedUserFingerprint ? (tracked.causalReceipt && observationUnchanged(tracked) ? "causal" : "matching") : "changed";
  const inputState = tracked.observationInputState?.() ?? (tracked.inputUnchanged ? (tracked.inputUnchanged() ? "unchanged" : "changed") : "unknown");
  const anchorState = !current?.lineageAnchor || !tracked.acceptedLineageAnchor ? "unavailable"
    : current.lineageAnchor === tracked.acceptedLineageAnchor ? "matching" : "changed";
  const proofReason = current?.userPayloadReason;
  const reasonClass = proofReason && ["author_payload", "author_root_missing", "ambiguous_author_root", "author_payload_empty", "author_payload_budget"].includes(proofReason)
    ? proofReason : "unclassified";
  const boundaryFields = {
    ...(tracked.diagnosticLeaseFingerprint ? { lease_fingerprint: tracked.diagnosticLeaseFingerprint } : {}),
    accepted_document_generation: tracked.acceptedDocumentGeneration ?? -1,
    document_generation: boundary?.documentGeneration ?? -1,
    document_generation_changed: boundary !== undefined && tracked.acceptedDocumentGeneration !== undefined
      && boundary.documentGeneration !== tracked.acceptedDocumentGeneration,
    document_revoked: boundary?.documentRevoked ?? false,
    accepted_input_revision: tracked.acceptedInputRevision ?? -1,
    input_revision: boundary?.inputRevision ?? -1,
    input_revision_changed: boundary !== undefined && tracked.acceptedInputRevision !== undefined
      && boundary.inputRevision !== tracked.acceptedInputRevision,
    input_available: boundary?.inputAvailable ?? false,
    input_revoked: boundary?.inputRevoked ?? false,
    accepted_observation_revision: tracked.acceptedObservationRevision ?? -1,
    observation_revision: boundary?.observationRevision ?? -1,
    observation_revision_changed: boundary !== undefined && tracked.acceptedObservationRevision !== undefined
      && boundary.observationRevision !== tracked.acceptedObservationRevision,
    observation_pending: boundary?.observationPending ?? false,
    observation_source: boundary?.observationSource ?? "unavailable",
    accepted_observation_source: tracked.acceptedObservationSource ?? "unavailable",
  };
  // Coalesce identical observations; shared byte/age retention owns stored evidence.
  const witness = JSON.stringify([payloadState, renderedState, anchorState, reasonClass, users.length, route === tracked.conversationRoute,
    inputState, tracked.navigationSuspended === true,
    snapshot.turns.filter(item => item.role === "assistant").length, ...Object.values(boundaryFields)]);
  if (tracked.ownershipWitness !== witness) {
    tracked.ownershipWitness = witness;
    const count = tracked.ownershipWitnessCount = (tracked.ownershipWitnessCount ?? 0) + 1;
    emitDiagnosticEvent("chatgpt_tela_work", "web_turn_ownership_observed", {
      contract_version: 1, payload_state: payloadState, anchor_state: anchorState,
      ...boundaryFields,
      rendered_payload_state: renderedState,
      accepted_key_count: users.length, route_matches: route === tracked.conversationRoute,
      reason_class: reasonClass,
      author_root_available: renderedFingerprint !== undefined, causal_receipt: tracked.causalReceipt === true,
      input_unchanged: inputState === "unchanged", navigation_suspended: tracked.navigationSuspended === true,
      observation_input_state: inputState,
      expected_author_characters: tracked.acceptedUserCharacters ?? 0,
      author_root_count: current?.userPayloadStructure?.rootCount ?? 0,
      author_outer_characters: current?.userPayloadStructure?.outerLength ?? 0,
      author_inner_characters: current?.userPayloadStructure?.innerLength ?? 0,
      author_candidate_count: current?.candidateFingerprints?.length ?? 0,
      author_expected_candidate_count: current?.candidateFingerprints?.filter(value => value === tracked.acceptedUserFingerprint).length ?? 0,
      author_digest_present: current?.contentFingerprint !== undefined,
      author_nested_roots: current?.userPayloadStructure?.nestedRoots === true,
      author_equivalent_roots: current?.userPayloadStructure?.equivalentRoots === true,
      ...current?.userPayloadProbe,
      witness_count: count,
    });
  }
  if (users.length > 1 || anchorState === "changed") {
    emitDiagnosticEvent("chatgpt_tela_work", "web_turn_identity_rejected", {
      reason_class: users.length > 1 ? "duplicate_accepted_key" : "accepted_anchor_changed",
    });
    throw new WebObservationUnproven("request_changed", "ChatGPT accepted user identity changed during the active Web turn");
  }
  const previous = new URL(tracked.conversationRoute);
  const provisional = isChatGptProvisionalConversationUrl(previous.href);
  const canonicalTransition = previous.origin === currentRoute.origin
    && (previous.pathname === "/" || provisional)
    && /^\/c\/[^/]+$/.test(currentRoute.pathname) && !isChatGptProvisionalConversationUrl(currentRoute.href);
  const accepted = snapshot.turns.filter(item => item.role === "user"
    && ownedAuthorFingerprint(item, tracked) === tracked.acceptedUserFingerprint);
  // Pin the first canonical candidate without committing it. A second navigation,
  // including back to the provisional route, cannot borrow this pending proof.
  if (tracked.pendingConversationRoute && route !== tracked.pendingConversationRoute) {
    emitDiagnosticEvent("chatgpt_tela_work", "web_turn_identity_rejected", {
      reason_class: "pending_route_changed", matching_user_count: accepted.length,
    });
    throw new WebObservationUnproven("conversation_changed", "ChatGPT conversation changed during the active Web turn");
  }
  if (tracked.navigationSuspended) {
    // Returning to a URL is not a conversation proof. A unique exact author and
    // the accepted document-scoped anchor must be present before any delivery.
    const returned = snapshot.turns.filter(item => item.role === "user"
      && matchChatGptAuthor(item, { questionFingerprint: tracked.acceptedUserFingerprint,
        presentationFingerprint: tracked.acceptedPresentationFingerprint,
        spacedFingerprint: tracked.acceptedSpacedFingerprint, connectorBodyFingerprint: tracked.acceptedConnectorBodyFingerprint }) !== undefined
      && (!tracked.acceptedLineageAnchor || item.lineageAnchor === tracked.acceptedLineageAnchor));
    if (returned.length !== 1) return false;
    tracked.navigationSuspended = false;
    emitDiagnosticEvent("chatgpt_tela_work", "web_turn_observation_resumed", { reason_class: "original_request_proven" });
  }
  if (route !== tracked.conversationRoute) {
    const next = new URL(route);
    const acceptedUser = accepted.length === 1 ? accepted[0] : undefined;
    const newLineages = new Set(snapshot.turns.flatMap(item => item.role === "assistant"
      && item.parentUserTurnKey && !tracked.baselineUserLineageKeys.has(item.parentUserTurnKey)
      ? [item.parentUserTurnKey] : []));
    const sameKey = acceptedUser?.key === tracked.userTurnKey;
    const provenRekey = acceptedUser !== undefined
      && !tracked.baselineUserLineageKeys.has(acceptedUser.key)
      && newLineages.size === 1 && newLineages.has(acceptedUser.key);
    // Route hydration and request rendering are independent observations. Keep an
    // incomplete transition pending; no progress, result handoff or answer can use it.
    // The runtime's owned-document signal still cancels reload/replacement/loss.
    if (canonicalTransition && acceptedUser && (sameKey || provenRekey)) {
      tracked.conversationRoute = route;
      // Commit the canonical parent together with the route: renderer hydration
      // replaces both keys. The exact author and unique new lineage above already
      // prove the request; retaining its provisional anchor would reject it again.
      tracked.userTurnKey = acceptedUser.key;
      if (acceptedUser.lineageAnchor) tracked.acceptedLineageAnchor = acceptedUser.lineageAnchor;
      else delete tracked.acceptedLineageAnchor;
      delete tracked.pendingConversationRoute;
      emitDiagnosticEvent("chatgpt_tela_work", "web_turn_identity_rebound", {
        reason_class: "canonical_route", renderer_key_changed: !sameKey,
      });
    } else if (canonicalTransition && (
      // An empty/unanchored renderer provides no contrary request identity. It
      // cannot authorize anything until the exact accepted request is rendered.
      accepted.length === 0 && !snapshot.turns.some(item => item.role === "user") && newLineages.size <= 1
      || current !== undefined && payloadState === "unavailable" && users.length === 1
        && snapshot.turns.filter(item => item.role === "user").every(item =>
          item.key === tracked.userTurnKey || tracked.baselineUserLineageKeys.has(item.key))
        && newLineages.size <= 1
      // A uniquely matching rekeyed request may precede its assistant lineage.
      || acceptedUser !== undefined && !tracked.baselineUserLineageKeys.has(acceptedUser.key) && newLineages.size === 0
    )) {
      tracked.pendingConversationRoute = route;
      return false;
    } else {
      emitDiagnosticEvent("chatgpt_tela_work", "web_turn_identity_rejected", {
        reason_class: "conversation_changed", matching_user_count: accepted.length,
        previous_route_initial: previous.pathname === "/", same_origin: previous.origin === next.origin,
        previous_route_provisional: provisional,
        route_kind: /^\/c\/[^/]+$/.test(next.pathname) ? "conversation" : next.pathname === "/" ? "initial" : "other",
        accepted_key_matches: sameKey, new_lineage_count: newLineages.size, rekey_proven: provenRekey,
      });
      throw new WebObservationUnproven("conversation_changed", "ChatGPT conversation changed during the active Web turn");
    }
  }
  if (payloadState === "changed") {
    const changeClass = inputState === "changed" ? "payload_changed_after_input_change"
      : inputState === "unchanged" ? "payload_changed_without_input_change"
        : inputState === "pending" ? "payload_changed_during_input_pending" : "payload_changed_with_unknown_input_state";
    emitDiagnosticEvent("chatgpt_tela_work", "web_turn_identity_rejected", { reason_class: "accepted_user_changed",
      comparison: changeClass,
      payload_state: payloadState, rendered_payload_state: renderedState, anchor_state: anchorState,
      accepted_request_fingerprint: diagnosticFingerprint(tracked.acceptedUserFingerprint),
      ...(renderedFingerprint === undefined ? {} : { observed_request_fingerprint: diagnosticFingerprint(renderedFingerprint) }),
      accepted_user_key_fingerprint: diagnosticFingerprint(tracked.userTurnKey),
      ...(tracked.diagnosticLineage ?? {}),
      input_unchanged: tracked.inputUnchanged?.() ?? false,
      observation_input_state: inputState,
    });
    throw new WebObservationUnproven("request_changed", "ChatGPT accepted user identity changed during the active Web turn");
  }
  // An input change is not evidence of a send, but it retires the sole
  // author-unmounted causal shortcut until exact author identity is visible.
  if (!current && accepted.length !== 1 && !observationUnchanged(tracked) && (tracked.inputUnchanged || tracked.observationInputState)) return false;
  // Missing author content is inconclusive, not evidence of a foreign request.
  // Do not deliver progress/results or accept a completed answer until proof returns.
  if (current && payloadState === "unavailable") return false;
  return true;
}

/** Final-only proof when first-send hydration unmounts the author, before or after the canonical rebind. */
export function resolveAssistantLineage(
  snapshot: ChatGptSurfaceSnapshot,
  tracked: TurnOwnership,
): AssistantLineageResolution {
  // A host hit-test is in flight. No stale author/route evidence may authorize delivery.
  if (tracked.observationInputState?.() === "pending") {
    if (!tracked.identityPending) emitDiagnosticEvent("chatgpt_tela_work", "web_turn_identity_pending", {
      reason_class: "inspection_input_pending", ...(tracked.diagnosticLineage ?? {}),
    });
    tracked.identityPending = true;
    return { assistants: [], ambiguous: false, identityPending: true };
  }
  // The exact composer receipt survives renderer rekeys on the same document.
  // A different route still needs the existing canonical transition proof.
  let boundary: ReturnType<NonNullable<TurnOwnership["diagnosticBoundary"]>> | undefined;
  try { boundary = tracked.diagnosticBoundary?.(); } catch { /* Missing evidence cannot prove a document. */ }
  const author = (turn: ChatGptTurnObservation | undefined) => ownedAuthorFingerprint(turn, tracked);
  const routeProven = assertTurnOwnership(snapshot, tracked, boundary);
  // Hydration can omit the accepted user bubble. Its exact accepted document/turn
  // anchor still proves the parent; an unanchored placeholder never does. Route
  // ownership above remains mandatory, including canonical-route hydration proof.
  const direct = routeProven ? assistantFor(snapshot, tracked.userTurnKey) : [];
  const anchored = tracked.acceptedLineageAnchor !== undefined
    && direct.length === 1 && direct[0]!.lineageAnchor === tracked.acceptedLineageAnchor;
  const acceptedUserPresent = snapshot.turns.some(item => item.role === "user" && item.key === tracked.userTurnKey);
  if (acceptedUserPresent && tracked.acceptedLineageAnchor && direct.some(item => item.lineageAnchor && item.lineageAnchor !== tracked.acceptedLineageAnchor)) {
    emitDiagnosticEvent("chatgpt_tela_work", "web_turn_identity_rejected", { reason_class: "assistant_anchor_changed" });
    throw new WebObservationUnproven("lineage_conflict", "ChatGPT assistant identity conflicts with the accepted document anchor");
  }
  const newUsers = snapshot.turns.filter(item => item.role === "user"
    && item.key !== tracked.userTurnKey && !tracked.baselineUserLineageKeys.has(item.key)
    && (!item.lineageAnchor || !tracked.baselineLineageAnchors?.has(item.lineageAnchor)));
  if (acceptedUserPresent && newUsers.length) {
    const acceptedIndex = snapshot.turns.findIndex(item => item.role === "user" && item.key === tracked.userTurnKey);
    if (routeProven && newUsers.length === 1 && snapshot.turns.indexOf(newUsers[0]!) > acceptedIndex) {
      const candidate = newUsers[0]!;
      const nextPending = tracked.pendingSteerings?.[0];
      if (nextPending && matchChatGptAuthor(candidate, nextPending) !== undefined) {
        tracked.pendingSteerings!.shift();
        promoteSteeringUserTurn(tracked, candidate, nextPending, false);
        return resolveAssistantLineage(snapshot, tracked);
      }
      const uncertainIndex = tracked.uncertainSteerings?.findIndex(proof => matchChatGptAuthor(candidate, proof) !== undefined) ?? -1;
      if (uncertainIndex >= 0) {
        const [recovered] = tracked.uncertainSteerings!.splice(uncertainIndex, 1);
        promoteSteeringUserTurn(tracked, candidate, recovered!, false);
        return resolveAssistantLineage(snapshot, tracked);
      }
    }
  }
  if (acceptedUserPresent && newUsers.length) {
    const acceptedIndex = snapshot.turns.findIndex(item => item.role === "user" && item.key === tracked.userTurnKey);
    const earlierUserCount = newUsers.filter(item => snapshot.turns.indexOf(item) < acceptedIndex).length;
    const sameDocumentReceipt = unchangedAcceptedDocument(tracked);
    const competingEvidence = {
      new_user_count: newUsers.length,
      earlier_user_count: earlierUserCount,
      readable_user_count: newUsers.filter(item => author(item) !== undefined).length,
      anchored_user_count: newUsers.filter(item => item.lineageAnchor !== undefined).length,
      accepted_pair_proven: anchored, same_document_receipt: sameDocumentReceipt,
    };
    // A virtualized history can reveal an earlier author absent from the send
    // baseline. Its position and an intact receipt allow observation to continue,
    // but do not establish its identity or authorize any answer/approval yet.
    if (routeProven && anchored && earlierUserCount === newUsers.length && sameDocumentReceipt) {
      if (!tracked.identityPending) emitDiagnosticEvent("chatgpt_tela_work", "web_turn_identity_pending", {
        reason_class: "earlier_user_unclassified", ...competingEvidence,
        ...(tracked.diagnosticLineage ?? {}),
      });
      tracked.identityPending = true;
      return { assistants: [], ambiguous: false, identityPending: true };
    }
    emitDiagnosticEvent("chatgpt_tela_work", "web_turn_identity_rejected", {
      reason_class: "competing_user", ...competingEvidence,
    });
    throw new WebObservationUnproven("lineage_conflict", "ChatGPT opened another user turn during the active Web turn");
  }
  if (!acceptedUserPresent && routeProven && newUsers.length === 1) {
    const candidate = newUsers[0]!;
    const nextPending = tracked.pendingSteerings?.[0];
    if (nextPending && matchChatGptAuthor(candidate, nextPending) !== undefined) {
      tracked.pendingSteerings!.shift();
      promoteSteeringUserTurn(tracked, candidate, nextPending, false);
      return resolveAssistantLineage(snapshot, tracked);
    }
    const uncertainIndex = tracked.uncertainSteerings?.findIndex(proof => matchChatGptAuthor(candidate, proof) !== undefined) ?? -1;
    if (uncertainIndex >= 0) {
      const [recovered] = tracked.uncertainSteerings!.splice(uncertainIndex, 1);
      promoteSteeringUserTurn(tracked, candidate, recovered!, false);
      return resolveAssistantLineage(snapshot, tracked);
    }
  }
  if (!acceptedUserPresent && newUsers.some(item => author(item) !== undefined
    && author(item) !== tracked.acceptedUserFingerprint)) {
    emitDiagnosticEvent("chatgpt_tela_work", "web_turn_identity_rejected", { reason_class: "foreign_request" });
    throw new WebObservationUnproven("lineage_conflict", "ChatGPT renderer request identity conflicts with the accepted request");
  }
  const rekeyCandidate = newUsers.length === 1
    && author(newUsers[0]) === tracked.acceptedUserFingerprint;
  const identityPending = !routeProven || !acceptedUserPresent && !anchored && !rekeyCandidate;
  if (tracked.identityPending !== identityPending) {
    tracked.identityPending = identityPending;
    if (identityPending) emitDiagnosticEvent("chatgpt_tela_work", "web_turn_identity_pending", {
      reason_class: routeProven ? "user_not_rendered" : "canonical_route_pending",
      ...(tracked.diagnosticLineage ?? {}),
      assistant_count: snapshot.turns.filter(item => item.role === "assistant").length,
      complete_assistant_count: snapshot.turns.filter(item => item.role === "assistant" && item.phase === "complete").length,
      accepted_user_present: acceptedUserPresent,
      anchored_assistant_present: anchored,
      approval_card_count: snapshot.approval?.cardCount ?? 0,
    });
    else emitDiagnosticEvent("chatgpt_tela_work", "web_turn_identity_resumed", {
      contract_version: 1, ...(tracked.diagnosticLineage ?? {}),
    });
  }
  if (!routeProven) return { assistants: [], ambiguous: false, identityPending: true };
  if (identityPending) {
    const candidates = snapshot.turns.filter(item => item.role === "assistant" && item.parentUserTurnKey
      && !tracked.baselineUserLineageKeys.has(item.parentUserTurnKey));
    if (new Set(candidates.map(item => item.parentUserTurnKey)).size > 1) {
      return { assistants: candidates, ambiguous: true };
    }
    return { assistants: [], ambiguous: false, identityPending: true };
  }
  if (direct.length > 0) {
    const users = snapshot.turns.filter(item => item.role === "user" && item.key === tracked.userTurnKey);
    if (users.length === 0 && anchored) return { assistants: direct, ambiguous: false };
    if (users.length !== 1 || author(users[0]) !== tracked.acceptedUserFingerprint) {
      emitDiagnosticEvent("chatgpt_tela_work", "web_turn_identity_rejected", { reason_class: "unproven_parent" });
      throw new WebObservationUnproven("lineage_conflict", "ChatGPT assistant parent does not prove the accepted request identity");
    }
    return { assistants: direct, ambiguous: false };
  }

  const byParent = new Map<string, ChatGptTurnObservation[]>();
  for (const turn of snapshot.turns) {
    if (turn.role !== "assistant" || !turn.parentUserTurnKey) continue;
    if (tracked.baselineUserLineageKeys.has(turn.parentUserTurnKey)) continue;
    const items = byParent.get(turn.parentUserTurnKey) ?? [];
    items.push(turn);
    byParent.set(turn.parentUserTurnKey, items);
  }
  if (byParent.size === 0) return { assistants: [], ambiguous: false };
  if (byParent.size > 1) {
    return { assistants: [...byParent.values()].flat(), ambiguous: true };
  }

  const [nextKey, assistants] = byParent.entries().next().value!;
  const user = snapshot.turns.find(item => item.role === "user" && item.key === nextKey);
  const matchingUsers = snapshot.turns.filter(item => item.role === "user"
    && author(item) === tracked.acceptedUserFingerprint);
  if (!user || author(user) !== tracked.acceptedUserFingerprint || matchingUsers.length !== 1) {
    emitDiagnosticEvent("chatgpt_tela_work", "web_turn_identity_rejected", {
      reason_class: "unproven_rekey", parent_user_present: user !== undefined,
      parent_fingerprint_matches: author(user) === tracked.acceptedUserFingerprint,
      matching_user_count: matchingUsers.length,
      user_count: snapshot.turns.filter(item => item.role === "user").length,
      prior_user_present: snapshot.turns.some(item => item.role === "user" && item.key === tracked.userTurnKey),
      new_lineage_count: byParent.size,
    });
    throw new WebObservationUnproven("lineage_conflict", "ChatGPT renderer rekey does not prove the accepted request identity");
  }
  emitDiagnosticEvent("chatgpt_tela_work", "web_turn_identity_rebound", { reason_class: "same_request" });
  tracked.userTurnKey = nextKey;
  if (user.lineageAnchor) tracked.acceptedLineageAnchor = user.lineageAnchor;
  else delete tracked.acceptedLineageAnchor;
  return { assistants, ambiguous: false };
}
