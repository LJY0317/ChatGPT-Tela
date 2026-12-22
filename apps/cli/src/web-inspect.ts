import type { WebDelegationAskResult, WebProviderId } from "@tela/web-delegation-core";

export function inspectionCommand(providerId: WebProviderId, profileSlot: number, sessionId?: string): string {
  return `tela web inspect --provider ${providerId} --slot ${profileSlot}`
    + (sessionId ? ` --session ${sessionId}` : "");
}

/** A hint is advisory; the broker still enforces profile ownership before opening. */
export function withWebInspectionHint<T extends WebDelegationAskResult & {
  readonly runtimeError?: string;
}>(result: T): T & { inspect?: string } {
  const { turn, session } = result;
  if (turn.status !== "waiting_approval" && result.submissionState !== "unconfirmed"
    && turn.submissionState !== "unconfirmed" && turn.code !== "submission_unconfirmed"
    && turn.failure?.code !== "submission_unconfirmed" && !result.observationError
    && !result.archiveError && !result.runtimeError) return result;
  return { ...result, inspect: inspectionCommand(session.providerId, session.profileSlot, session.id) };
}
