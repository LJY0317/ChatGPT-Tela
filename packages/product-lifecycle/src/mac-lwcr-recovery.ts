import { emitDiagnosticEvent } from "@tela/core";
import {
  assertLaunchdJobDefinition,
  describeLaunchdEvidence,
  launchdJobFailureEvidence,
  type LaunchConstraintStage,
} from "./launchd-inspection";
import { readOwnershipManifest, type OwnedResource } from "./ownership";
import {
  ServiceRegistrationManager,
  type ServiceRegistrationCommandResult,
  type ServiceRegistrationCommandRunner,
} from "./service-registration";
import { PACKAGED_TRANSITION_TIMEOUT_MS } from "./service-shutdown";

export const MAC_LAUNCHD_POLL_INTERVAL_MS = 50;
// launchd ThrottleInterval defaults to 10s, so a stage 1 kickstart right after a spawn failure
// can block for ~10-12s; give it headroom past the 10s default command timeout within the 60s deadline.
export const STAGE1_KICKSTART_TIMEOUT_MS = 15_000;
const MENU_BAR_STALE_SETTLE_MS = 1_000;

type ServiceRegistrationResource = Extract<OwnedResource, { readonly kind: "service-registration" }>;

function sleep(ms: number): Promise<void> {
  return new Promise(resolvePromise => setTimeout(resolvePromise, ms));
}

/** Includes only bounded, parsed OS evidence; safe to project through maintenance results. */
export class PackagedServiceTransitionError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "PackagedServiceTransitionError";
  }
}

export interface MacLaunchdJobObservation {
  readonly state: "running" | "stopped" | "starting";
  readonly detail: string;
  readonly evidence: ReturnType<typeof launchdJobFailureEvidence>;
  readonly launchConstraintViolation?: boolean;
  readonly launchConstraintStage?: LaunchConstraintStage;
  readonly spawnFailed?: boolean;
}

export function isMacLoginAgentHealthy(observed: MacLaunchdJobObservation): boolean {
  return !observed.launchConstraintViolation
    && !observed.spawnFailed
    && observed.evidence.needsLWCRUpdate !== "yes"
    && (observed.state === "running" || observed.state === "stopped");
}

export async function observeMacLaunchdJob(input: {
  readonly runner: ServiceRegistrationCommandRunner;
  readonly userId: number;
  readonly resource: ServiceRegistrationResource;
}): Promise<MacLaunchdJobObservation> {
  const target = `gui/${input.userId}/${input.resource.registrationId}`;
  const result = await input.runner.run("/bin/launchctl", ["print", target]);
  if (result.exitCode !== 0) throw new Error(`launchd service status failed (exit code ${result.exitCode})`);
  const identity = input.resource.identity;
  assertLaunchdJobDefinition(result.stdout, identity?.definitionPath, identity?.macBundleProgram);
  const evidence = launchdJobFailureEvidence(result.stdout);
  const detail = describeLaunchdEvidence(evidence);
  if (evidence.launchConstraintViolation) {
    return {
      state: "stopped",
      detail,
      evidence,
      launchConstraintViolation: true,
      launchConstraintStage: evidence.launchConstraintStage,
      spawnFailed: true,
    };
  }
  if (evidence.spawnFailed === "yes") return { state: "stopped", detail, evidence, spawnFailed: true };
  if (evidence.state === "running") return { state: "running", detail, evidence };
  if (evidence.state === "not running" || evidence.state === "exited") return { state: "stopped", detail, evidence };
  if (evidence.state === "xpcproxy" || evidence.state === "spawn scheduled") return { state: "starting", detail, evidence };
  throw new Error(`launchd service state is unsupported (${detail})`);
}

async function refreshMacBundledAgent(input: {
  readonly service: string;
  readonly manifestPath: string;
  readonly resource: ServiceRegistrationResource;
  readonly registrationManager: ServiceRegistrationManager;
}): Promise<void> {
  if (!input.resource.identity?.macBundleProgram) {
    throw new PackagedServiceTransitionError(`Launch Constraint violation for ${input.service}: stale LWCR was reported for an agent outside the owned macOS app bundle`);
  }
  const manifest = readOwnershipManifest(input.manifestPath);
  if (!manifest) {
    throw new PackagedServiceTransitionError(`Launch Constraint violation for ${input.service}: bundled app ownership manifest is unavailable, so LWCR refresh was refused`);
  }
  try {
    const result = await input.registrationManager.refreshBundledAgent(input.resource, manifest);
    if (result === "requiresApproval") {
      throw new PackagedServiceTransitionError(`Launch Constraint violation for ${input.service}: macOS requires approval in System Settings > Login Items & Extensions. Registration was preserved and LWCR refresh was skipped.`);
    }
  } catch (error) {
    if (error instanceof PackagedServiceTransitionError) throw error;
    throw new PackagedServiceTransitionError(`Launch Constraint violation for ${input.service}: owned LWCR refresh failed (${error instanceof Error ? error.message : "registration state unavailable"})`, error);
  }
}

async function waitForStage2OrRecovered(input: {
  readonly service: string;
  readonly observe: () => Promise<MacLaunchdJobObservation>;
  readonly isRecovered: (observed: MacLaunchdJobObservation) => boolean;
  readonly deadline: number;
}): Promise<MacLaunchdJobObservation | { readonly timedOut: true; readonly detail: string; readonly cause?: unknown }> {
  let lastError: unknown;
  let lastObservation = "unknown";
  for (;;) {
    let observed: MacLaunchdJobObservation | undefined;
    try {
      observed = await input.observe();
      lastObservation = observed.detail;
      lastError = undefined;
    } catch (error) {
      lastError = error;
      lastObservation = error instanceof Error ? error.message : "inspection failed";
    }
    if (observed && input.isRecovered(observed)) return observed;
    if (observed?.launchConstraintStage === "stage2") return observed;
    if (observed?.spawnFailed && !observed.launchConstraintViolation) {
      throw new PackagedServiceTransitionError(`launchd spawn failed for ${input.service} (${observed.detail})`);
    }
    if (Date.now() >= input.deadline) break;
    await sleep(MAC_LAUNCHD_POLL_INTERVAL_MS);
  }
  return { timedOut: true, detail: lastObservation, cause: lastError };
}

/**
 * Single state rule for macOS bundled-agent LWCR recovery (shared by chat, gateway, and menu-bar):
 * stage1 (CODESIGNING + no exit code + needs LWCR) -> one kickstart -> wait for stage2 (78) or recovered;
 * stage2 (78 + needs LWCR) -> owned SMAppService refresh -> optional kickstart for on-demand daemons.
 */
export async function recoverMacBundledAgentLwcr(input: {
  readonly service: string;
  readonly manifestPath: string;
  readonly resource: ServiceRegistrationResource;
  readonly runner: ServiceRegistrationCommandRunner;
  readonly registrationManager: ServiceRegistrationManager;
  readonly userId: number;
  readonly observed: MacLaunchdJobObservation;
  readonly deadline: number;
  readonly resumeStarted: number;
  readonly kickstartAfterRefresh: boolean;
  readonly isRecovered: (observed: MacLaunchdJobObservation) => boolean;
}): Promise<
  | { readonly outcome: "recovered"; readonly observed: MacLaunchdJobObservation }
  | { readonly outcome: "refreshed"; readonly kickstartResult?: ServiceRegistrationCommandResult }
> {
  const { service, resource, runner, userId, deadline, resumeStarted } = input;
  const target = `gui/${userId}/${resource.registrationId}`;
  const observe = () => observeMacLaunchdJob({ runner, userId, resource });
  const startMac = (timeoutMs?: number) => runner.run("/bin/launchctl", ["kickstart", target], timeoutMs);

  let stage2Observed = input.observed;
  if (input.observed.launchConstraintStage === "stage1") {
    emitDiagnosticEvent("chatgpt_tela_update", "lwcr_resume_step", {
      service, step: "stage1", lwcr_stage: "stage1", elapsed_ms: Date.now() - resumeStarted, launchd: input.observed.detail.slice(0, 160),
    });
    const kickTimeoutMs = Math.min(STAGE1_KICKSTART_TIMEOUT_MS, Math.max(100, deadline - Date.now()));
    const kickStarted = Date.now();
    const advance = await startMac(kickTimeoutMs);
    const kickDurationMs = Date.now() - kickStarted;
    emitDiagnosticEvent("chatgpt_tela_update", "lwcr_resume_step", {
      service, step: "stage1_kickstart", lwcr_stage: "stage1",
      exit_code: advance.exitCode, duration_ms: kickDurationMs, elapsed_ms: Date.now() - resumeStarted,
    });
    // Judge stage 1 kickstart by its observed effect rather than its exit code:
    // launchd throttle or immediate EX_CONFIG can return non-zero even when the job advances.
    const next = await waitForStage2OrRecovered({ service, observe, isRecovered: input.isRecovered, deadline });
    if ("timedOut" in next) {
      emitDiagnosticEvent("chatgpt_tela_update", "lwcr_resume_step", {
        service, step: "stage1_timeout", lwcr_stage: "stage1",
        exit_code: advance.exitCode, duration_ms: kickDurationMs, elapsed_ms: Date.now() - resumeStarted,
        launchd: next.detail.slice(0, 160),
      });
      throw new PackagedServiceTransitionError(
        `Launch Constraint stage 1 for ${service} did not advance to EX_CONFIG (78) or ${input.kickstartAfterRefresh ? "running" : "settled"} after second kickstart (launchctl exit code ${advance.exitCode}; ${next.detail})`,
        next.cause,
      );
    }
    if (input.isRecovered(next)) {
      const step = input.kickstartAfterRefresh ? "running" : "settled";
      emitDiagnosticEvent("chatgpt_tela_update", "lwcr_resume_step", {
        service, step, lwcr_stage: step, from_stage: "stage1",
        elapsed_ms: Date.now() - resumeStarted, launchd: next.detail.slice(0, 160),
      });
      return { outcome: "recovered", observed: next };
    }
    stage2Observed = next;
    emitDiagnosticEvent("chatgpt_tela_update", "lwcr_resume_step", {
      service, step: "stage2", lwcr_stage: "stage2", from_stage: "stage1",
      elapsed_ms: Date.now() - resumeStarted, launchd: stage2Observed.detail.slice(0, 160),
    });
  } else {
    emitDiagnosticEvent("chatgpt_tela_update", "lwcr_resume_step", {
      service, step: "stage2", lwcr_stage: "stage2", elapsed_ms: Date.now() - resumeStarted, launchd: stage2Observed.detail.slice(0, 160),
    });
  }

  const started = Date.now();
  // Evidence for issue #1: launchd fields only (no paths or identities).
  await refreshMacBundledAgent({
    service,
    manifestPath: input.manifestPath,
    resource,
    registrationManager: input.registrationManager,
  }).catch(error => {
    emitDiagnosticEvent("chatgpt_tela_update", "lwcr_recovery", {
      service, lwcr_stage: "stage2", launchd: stage2Observed.detail.slice(0, 160),
      outcome: "failed", duration_ms: Date.now() - started, elapsed_ms: Date.now() - resumeStarted,
    });
    throw error;
  });
  emitDiagnosticEvent("chatgpt_tela_update", "lwcr_recovery", {
    service, lwcr_stage: "refreshed", launchd: stage2Observed.detail.slice(0, 160),
    outcome: "refreshed", duration_ms: Date.now() - started, elapsed_ms: Date.now() - resumeStarted,
  });
  emitDiagnosticEvent("chatgpt_tela_update", "lwcr_resume_step", {
    service, step: "refreshed", lwcr_stage: "refreshed", from_stage: "stage2",
    elapsed_ms: Date.now() - resumeStarted, launchd: stage2Observed.detail.slice(0, 160),
  });

  if (!input.kickstartAfterRefresh) {
    return { outcome: "refreshed" };
  }
  const retry = await startMac();
  if (retry.exitCode !== 0) {
    throw new PackagedServiceTransitionError(`Launch Constraint / LWCR refresh completed for ${service}, but the single kickstart failed (launchctl exit code ${retry.exitCode})`);
  }
  return { outcome: "refreshed", kickstartResult: retry };
}

async function waitForLoginAgentSettled(input: {
  readonly observe: () => Promise<MacLaunchdJobObservation>;
  readonly deadline: number;
  readonly waitWhileNeedsLwcrOnly?: boolean;
}): Promise<MacLaunchdJobObservation> {
  let lastError: unknown;
  let lastObservation = "unknown";
  for (;;) {
    let observed: MacLaunchdJobObservation | undefined;
    try {
      observed = await input.observe();
      lastObservation = observed.detail;
      lastError = undefined;
    } catch (error) {
      lastError = error;
      lastObservation = error instanceof Error ? error.message : "inspection failed";
    }
    if (observed) {
      if (observed.launchConstraintViolation || observed.spawnFailed) return observed;
      if (observed.state !== "starting") {
        if (!input.waitWhileNeedsLwcrOnly || observed.evidence.needsLWCRUpdate !== "yes" || observed.state === "running") {
          return observed;
        }
      }
    }
    if (Date.now() >= input.deadline) break;
    await sleep(MAC_LAUNCHD_POLL_INTERVAL_MS);
  }
  throw new PackagedServiceTransitionError(`packaged menu-bar agent did not settle (${lastObservation})`, lastError);
}

/**
 * Verify that a bundled macOS RunAtLoad login agent (`io.tela.menu-bar`) is not
 * left in a stale-LWCR or spawn-failed state after registration or replacement.
 * Reuses the same owned two-stage LWCR recovery rule as chat and gateway.
 */
export async function ensureMacBundledMenuBarAgentReady(input: {
  readonly manifestPath: string;
  readonly resource: ServiceRegistrationResource;
  readonly runner: ServiceRegistrationCommandRunner;
  readonly userId?: number;
  readonly timeoutMs?: number;
}): Promise<void> {
  const identity = input.resource.identity;
  if (!identity || identity.platform !== "darwin" || !identity.macBundleProgram) return;
  const userId = input.userId ?? (typeof process.getuid === "function" ? process.getuid() : undefined);
  if (userId === undefined) throw new Error("macOS packaged menu-bar verification requires a user id");

  const timeoutMs = input.timeoutMs ?? PACKAGED_TRANSITION_TIMEOUT_MS;
  const started = Date.now();
  const deadline = started + timeoutMs;
  const observe = () => observeMacLaunchdJob({ runner: input.runner, userId, resource: input.resource });

  const initial = await observe();
  if (isMacLoginAgentHealthy(initial)) return;

  emitDiagnosticEvent("chatgpt_tela_update", "lwcr_resume_step", {
    service: "menu-bar",
    step: "initial",
    lwcr_stage: initial.launchConstraintStage ?? (initial.state === "running" ? "running" : "none"),
    elapsed_ms: Date.now() - started,
    launchd: initial.detail.slice(0, 160),
  });

  let current = initial;
  if (current.state === "starting") {
    current = await waitForLoginAgentSettled({ observe, deadline });
  }

  if (current.evidence.needsLWCRUpdate === "yes" && !current.launchConstraintViolation && current.state !== "running") {
    const settleDeadline = Math.min(deadline, Date.now() + MENU_BAR_STALE_SETTLE_MS);
    try {
      current = await waitForLoginAgentSettled({ observe, deadline: settleDeadline, waitWhileNeedsLwcrOnly: true });
    } catch {
      current = await observe();
    }
    if (current.evidence.needsLWCRUpdate === "yes" && !current.launchConstraintViolation && current.state !== "running") {
      const target = `gui/${userId}/${input.resource.registrationId}`;
      const kickResult = await input.runner.run("/bin/launchctl", ["kickstart", target]);
      try {
        current = await waitForLoginAgentSettled({ observe, deadline });
      } catch (error) {
        if (kickResult.exitCode !== 0) {
          throw new PackagedServiceTransitionError(`normal start for menu-bar failed (launchctl exit code ${kickResult.exitCode}; ${current.detail})`, error);
        }
        throw error;
      }
      emitDiagnosticEvent("chatgpt_tela_update", "lwcr_resume_step", {
        service: "menu-bar",
        step: "after_first_kickstart",
        lwcr_stage: current.launchConstraintStage ?? "none",
        exit_code: kickResult.exitCode,
        elapsed_ms: Date.now() - started,
        launchd: current.detail.slice(0, 160),
      });
    }
  }

  if (current.launchConstraintViolation) {
    const registrationManager = new ServiceRegistrationManager({
      platform: "darwin",
      runner: input.runner,
      userId,
    });
    const recovery = await recoverMacBundledAgentLwcr({
      service: "menu-bar",
      manifestPath: input.manifestPath,
      resource: input.resource,
      runner: input.runner,
      registrationManager,
      userId,
      observed: current,
      deadline,
      resumeStarted: started,
      kickstartAfterRefresh: false,
      isRecovered: isMacLoginAgentHealthy,
    });
    if (recovery.outcome === "recovered") return;
    const finalObserved = await waitForLoginAgentSettled({ observe, deadline });
    if (finalObserved.launchConstraintViolation) {
      emitDiagnosticEvent("chatgpt_tela_update", "lwcr_violation_final", {
        service: "menu-bar",
        launchd: finalObserved.detail.slice(0, 160),
      });
      throw new PackagedServiceTransitionError("Launch Constraint violation persisted for menu-bar after one owned LWCR refresh");
    }
    if (finalObserved.spawnFailed) {
      throw new PackagedServiceTransitionError(`launchd spawn failed for menu-bar (${finalObserved.detail})`);
    }
    if (finalObserved.evidence.needsLWCRUpdate === "yes") {
      throw new PackagedServiceTransitionError(`Launch Constraint violation persisted for menu-bar after one owned LWCR refresh (${finalObserved.detail})`);
    }
    emitDiagnosticEvent("chatgpt_tela_update", "lwcr_resume_step", {
      service: "menu-bar",
      step: "settled",
      lwcr_stage: "settled",
      from_stage: "refreshed",
      elapsed_ms: Date.now() - started,
      launchd: finalObserved.detail.slice(0, 160),
    });
    return;
  }

  if (current.spawnFailed) {
    throw new PackagedServiceTransitionError(`launchd spawn failed for menu-bar (${current.detail})`);
  }
  if (current.evidence.needsLWCRUpdate === "yes") {
    throw new PackagedServiceTransitionError(`Launch Constraint violation for menu-bar: stale LWCR reported by launchd (${current.detail})`);
  }
}
