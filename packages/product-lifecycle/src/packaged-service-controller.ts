import { emitDiagnosticEvent, windowsPowerShellArguments } from "@tela/core";
import type { LaunchConstraintStage } from "./launchd-inspection";
import {
  MAC_LAUNCHD_POLL_INTERVAL_MS,
  observeMacLaunchdJob,
  PackagedServiceTransitionError,
  recoverMacBundledAgentLwcr,
  type MacLaunchdJobObservation,
} from "./mac-lwcr-recovery";
import type { PackagedInstallBlueprint } from "./packaged-install";
import {
  type PackagedRepairServiceController,
} from "./packaged-repair";
import {
  type PackagedUpgradeServiceController,
} from "./packaged-upgrade";
import {
  ServiceRegistrationManager,
  SystemServiceRegistrationCommandRunner,
  type ServiceRegistrationCommandResult,
  type ServiceRegistrationCommandRunner,
} from "./service-registration";
import type { TelaServiceId } from "./layout";
import { PACKAGED_TRANSITION_TIMEOUT_MS, PackagedServiceShutdownNotStartedError } from "./service-shutdown";

export { PackagedServiceTransitionError };

export interface PackagedServiceControlIdentity {
  readonly platform: PackagedInstallBlueprint["platform"];
  readonly paths: PackagedInstallBlueprint["paths"];
  readonly services: readonly Pick<PackagedInstallBlueprint["services"][number], "service" | "resource">[];
}

// Normal Desktop quit plus owned child cleanup can exceed ten seconds.
// Keep one bounded lifecycle budget for the platform transition.
const DEFAULT_TRANSITION_TIMEOUT_MS = PACKAGED_TRANSITION_TIMEOUT_MS;
const POLL_INTERVAL_MS = MAC_LAUNCHD_POLL_INTERVAL_MS;

function sleep(ms: number): Promise<void> {
  return new Promise(resolvePromise => setTimeout(resolvePromise, ms));
}

function commandFailure(action: string, result: ServiceRegistrationCommandResult): Error {
  const detail = result.stderr.trim() || result.stdout.trim();
  return new Error(`${action} failed${detail ? `: ${detail.slice(0, 240)}` : ""}`);
}

function exactRegistrationId(blueprint: PackagedServiceControlIdentity, service: TelaServiceId): string {
  const entry = blueprint.services.find(candidate => candidate.service === service);
  if (!entry) throw new Error(`packaged service blueprint is missing ${service}`);
  if (!entry.resource.identity || entry.resource.identity.platform !== blueprint.platform) {
    throw new Error(`packaged ${service} service identity does not match blueprint platform`);
  }
  return entry.resource.registrationId;
}

type PackagedServiceObservation = {
  readonly state: "running" | "stopped" | "starting";
  readonly detail: string;
  readonly evidence?: MacLaunchdJobObservation["evidence"];
  readonly launchConstraintViolation?: boolean;
  readonly launchConstraintStage?: LaunchConstraintStage;
  readonly spawnFailed?: boolean;
};

function parseSystemdState(result: ServiceRegistrationCommandResult): "running" | "stopped" {
  const state = result.stdout.trim();
  if (result.exitCode === 0 && state === "active") return "running";
  if ((result.exitCode === 3 || result.exitCode === 0) && (state === "inactive" || state === "failed")) return "stopped";
  throw commandFailure("systemd service status", result);
}

function parseWindowsState(result: ServiceRegistrationCommandResult): "running" | "stopped" {
  if (result.exitCode !== 0) throw commandFailure("Windows scheduled-task status", result);
  const state = result.stdout.trim().toLowerCase();
  if (state === "running") return "running";
  if (state === "ready") return "stopped";
  throw new Error(`Windows scheduled-task state is transitional or unsupported: ${state || "empty"}`);
}

export class PackagedPlatformServiceController implements PackagedUpgradeServiceController, PackagedRepairServiceController {
  readonly #blueprint: PackagedServiceControlIdentity;
  readonly #runner: ServiceRegistrationCommandRunner;
  readonly #registrationManager: ServiceRegistrationManager;
  readonly #shutdownService: (service: TelaServiceId) => Promise<void>;
  readonly #prepareShutdownService: ((service: TelaServiceId) => Promise<void>) | undefined;
  readonly #waitUntilReady: ((service: TelaServiceId, timeoutMs: number) => Promise<void>) | undefined;
  readonly #verifyStoppedService: ((service: TelaServiceId) => Promise<void>) | undefined;
  readonly #transitionTimeoutMs: number;
  readonly #userId: number | undefined;
  readonly #stopDeadlines = new Map<TelaServiceId, number>();

  constructor(input: {
    readonly blueprint: PackagedServiceControlIdentity;
    readonly shutdownService: (service: TelaServiceId) => Promise<void>;
    readonly prepareShutdownService?: ((service: TelaServiceId) => Promise<void>) | undefined;
    readonly waitUntilReady?: ((service: TelaServiceId, timeoutMs: number) => Promise<void>) | undefined;
    readonly verifyStoppedService?: ((service: TelaServiceId) => Promise<void>) | undefined;
    readonly runner?: ServiceRegistrationCommandRunner;
    readonly transitionTimeoutMs?: number;
    readonly userId?: number;
  }) {
    this.#blueprint = input.blueprint;
    this.#shutdownService = input.shutdownService;
    this.#prepareShutdownService = input.prepareShutdownService;
    this.#waitUntilReady = input.waitUntilReady;
    this.#verifyStoppedService = input.verifyStoppedService;
    this.#runner = input.runner ?? new SystemServiceRegistrationCommandRunner();
    this.#registrationManager = new ServiceRegistrationManager({
      platform: input.blueprint.platform,
      runner: this.#runner,
      ...(input.userId === undefined ? {} : { userId: input.userId }),
    });
    this.#transitionTimeoutMs = input.transitionTimeoutMs ?? DEFAULT_TRANSITION_TIMEOUT_MS;
    if (!Number.isSafeInteger(this.#transitionTimeoutMs) || this.#transitionTimeoutMs < 100 || this.#transitionTimeoutMs > 60_000) {
      throw new Error("packaged service transition timeout is invalid");
    }
    this.#userId = input.userId ?? (typeof process.getuid === "function" ? process.getuid() : undefined);
  }

  async #observe(service: TelaServiceId): Promise<PackagedServiceObservation> {
    const registrationId = exactRegistrationId(this.#blueprint, service);
    if (this.#blueprint.platform === "linux") {
      const state = parseSystemdState(await this.#runner.run("systemctl", ["--user", "is-active", registrationId]));
      return { state, detail: `last state: ${state}` };
    }
    if (this.#blueprint.platform === "win32") {
      const script = [
        "$s=New-Object -ComObject Schedule.Service; $s.Connect(); $t=$s.GetFolder('\\').GetTask($telaArguments[0]);",
        "switch([int]$t.State){4{'Running'}3{'Ready'}2{'Queued'}1{'Disabled'}0{'Unknown'}default{[string]$t.State}}",
      ].join(" ");
      const state = parseWindowsState(await this.#runner.run("powershell.exe", windowsPowerShellArguments(script, [registrationId])));
      return { state, detail: `last state: ${state}` };
    }
    if (this.#userId === undefined) throw new Error("macOS packaged service control requires a user id");
    const entry = this.#blueprint.services.find(candidate => candidate.service === service)!;
    return observeMacLaunchdJob({
      runner: this.#runner,
      userId: this.#userId,
      resource: entry.resource,
    });
  }

  async inspect(service: TelaServiceId): Promise<"running" | "stopped"> {
    const observed = await this.#observe(service);
    if (observed.state === "starting") throw new Error("launchd service state is transitional: xpcproxy");
    if (observed.state === "stopped") await this.#verifyStoppedService?.(service);
    return observed.state;
  }

  async #waitFor(service: TelaServiceId, expected: "running" | "stopped", deadline = Date.now() + this.#transitionTimeoutMs,
    launchConstraintFailure?: string, returnOnLaunchConstraint = false): Promise<PackagedServiceObservation> {
    let lastError: unknown;
    let lastObservation = "unknown";
    while (Date.now() < deadline) {
      let observed: PackagedServiceObservation | undefined;
      try {
        observed = await this.#observe(service);
        lastObservation = observed.detail;
        lastError = undefined;
      } catch (error) {
        lastError = error;
        lastObservation = error instanceof Error ? error.message : "inspection failed";
      }
      if (observed?.launchConstraintViolation) {
        if (returnOnLaunchConstraint) return observed;
        emitDiagnosticEvent("chatgpt_tela_update", "lwcr_violation_final", { service, launchd: observed.detail.slice(0, 160) });
        throw new PackagedServiceTransitionError(launchConstraintFailure
          ?? `Launch Constraint violation for ${service}: stale LWCR reported by launchd`);
      }
      if (expected === "running" && observed?.spawnFailed) {
        throw new PackagedServiceTransitionError(`launchd spawn failed for ${service} (${observed.detail})`);
      }
      if (observed?.state === expected) return observed;
      await sleep(POLL_INTERVAL_MS);
    }
    const message = `packaged ${service} service did not become ${expected} (${lastObservation})`;
    if (this.#blueprint.platform === "darwin") throw new PackagedServiceTransitionError(message, lastError);
    throw new Error(message, lastError ? { cause: lastError } : undefined);
  }

  /** Check every participant before stopping the first; admission is still rechecked by shutdown. */
  async prepare(services: readonly TelaServiceId[]): Promise<void> {
    for (const service of services) {
      if (await this.inspect(service) === "running") await this.#prepareShutdownService?.(service);
    }
  }

  async quiesce(service: TelaServiceId): Promise<void> {
    if (await this.inspect(service) === "stopped") return;
    const deadline = Date.now() + this.#transitionTimeoutMs;
    this.#stopDeadlines.set(service, deadline);
    // Service authority, not an OS stop command, decides whether active work may end.
    // Refusal/unreachable identity is final for this attempt: never escalate or bypass it.
    try { await this.#shutdownService(service); }
    catch (error) {
      if (error instanceof PackagedServiceShutdownNotStartedError && error.service === service) this.#stopDeadlines.delete(service);
      throw error;
    }
    await this.#waitFor(service, "stopped", deadline);
  }

  async settleQuiescence(): Promise<boolean> {
    // Observes only the requested service registrations. Never re-sends quit,
    // extends their deadlines or starts a replacement over a live old service.
    if (this.#stopDeadlines.size === 0) return false;
    for (const [service, deadline] of this.#stopDeadlines) {
      try {
        if (await this.inspect(service) === "stopped") continue;
        await this.#waitFor(service, "stopped", deadline);
      } catch { return false; }
    }
    return true;
  }

  async #ready(service: TelaServiceId, deadline: number): Promise<void> {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`packaged ${service} service readiness deadline expired`);
    await this.#waitUntilReady?.(service, remaining);
  }

  async resume(service: TelaServiceId): Promise<void> {
    const resumeStarted = Date.now();
    const deadline = resumeStarted + this.#transitionTimeoutMs;
    const initial = await this.#observe(service);
    const staleLWCR = initial.launchConstraintViolation === true;
    if (this.#blueprint.platform === "darwin") {
      emitDiagnosticEvent("chatgpt_tela_update", "lwcr_resume_step", {
        service, step: "initial", lwcr_stage: initial.launchConstraintStage ?? (initial.state === "running" ? "running" : "none"),
        elapsed_ms: Date.now() - resumeStarted, launchd: initial.detail.slice(0, 160),
      });
    }
    if (initial.state === "running") {
      await this.#ready(service, deadline);
      return;
    }
    if (initial.state === "stopped") await this.#verifyStoppedService?.(service);
    const registrationId = exactRegistrationId(this.#blueprint, service);
    const startMac = (timeoutMs?: number) =>
      this.#runner.run("/bin/launchctl", ["kickstart", `gui/${this.#userId}/${registrationId}`], timeoutMs);
    let lwcrRefreshed = false;
    // Single state rule for macOS LWCR recovery:
    // stage1 (CODESIGNING + no exit code + needs LWCR) -> one kickstart -> wait for stage2 (78) or running;
    // stage2 (78 + needs LWCR) -> refresh -> one kickstart -> verify running.
    const recoverLwcr = async (observed: PackagedServiceObservation): Promise<"running" | ServiceRegistrationCommandResult> => {
      if (this.#userId === undefined) throw new Error("macOS packaged service control requires a user id");
      const entry = this.#blueprint.services.find(candidate => candidate.service === service)!;
      const recovery = await recoverMacBundledAgentLwcr({
        service,
        manifestPath: this.#blueprint.paths.installManifest,
        resource: entry.resource,
        runner: this.#runner,
        registrationManager: this.#registrationManager,
        userId: this.#userId,
        observed: observed as MacLaunchdJobObservation,
        deadline,
        resumeStarted,
        kickstartAfterRefresh: true,
        isRecovered: candidate => candidate.state === "running",
      });
      if (recovery.outcome === "recovered") return "running";
      lwcrRefreshed = true;
      return recovery.kickstartResult!;
    };
    let result: ServiceRegistrationCommandResult;
    if (initial.state === "starting") {
      // Do not replace an in-flight xpcproxy; observe the outcome. Its first
      // EX_CONFIG may arrive only after this finish began.
      const settled = await this.#waitFor(service, "running", deadline, undefined, true);
      if (!settled.launchConstraintViolation) { await this.#ready(service, deadline); return; }
      await this.#verifyStoppedService?.(service);
      const recovery = await recoverLwcr(settled);
      if (recovery === "running") { await this.#ready(service, deadline); return; }
      result = recovery;
    } else if (this.#blueprint.platform === "darwin" && staleLWCR) {
      // Follow the unified stage rule: stage1 advances via one kickstart; stage2 refreshes directly.
      const recovery = await recoverLwcr(initial);
      if (recovery === "running") { await this.#ready(service, deadline); return; }
      result = recovery;
    } else {
      if (this.#blueprint.platform === "linux") {
        result = await this.#runner.run("systemctl", ["--user", "start", registrationId]);
      } else if (this.#blueprint.platform === "win32") {
        const script = "$s=New-Object -ComObject Schedule.Service; $s.Connect(); $t=$s.GetFolder('\\').GetTask($telaArguments[0]); if([int]$t.State -ne 4){$null=$t.Run($null)}";
        result = await this.#runner.run("powershell.exe", windowsPowerShellArguments(script, [registrationId]));
      } else {
        if (this.#userId === undefined) throw new Error("macOS packaged service control requires a user id");
        result = await startMac();
      }
    }
    if (this.#blueprint.platform === "darwin" && initial.state === "stopped" && !staleLWCR) {
      let afterStart: PackagedServiceObservation | undefined;
      try { afterStart = await this.#observe(service); }
      catch { /* Preserve the launchctl result when post-start inspection is unavailable. */ }
      emitDiagnosticEvent("chatgpt_tela_update", "lwcr_resume_step", {
        service, step: "after_first_kickstart", lwcr_stage: afterStart?.launchConstraintStage ?? "none",
        exit_code: result.exitCode, elapsed_ms: Date.now() - resumeStarted, launchd: (afterStart?.detail ?? "unavailable").slice(0, 160),
      });
      if (afterStart?.launchConstraintViolation) {
        const recovery = await recoverLwcr(afterStart);
        if (recovery === "running") { await this.#ready(service, deadline); return; }
        result = recovery;
      }
    }
    if (result.exitCode !== 0) {
      if (this.#blueprint.platform === "darwin") {
        let observation = "OS state unavailable";
        try { observation = (await this.#observe(service)).detail; } catch { /* A failed print cannot change start failure. */ }
        throw new PackagedServiceTransitionError(`normal start for ${service} failed (launchctl exit code ${result.exitCode}; ${observation})`);
      }
      throw commandFailure(`normal start for ${service}`, result);
    }
    const persistedLwcrMessage = `Launch Constraint violation persisted for ${service} after one owned LWCR refresh and kickstart`;
    let finalObserved = await this.#waitFor(service, "running", deadline,
      lwcrRefreshed ? persistedLwcrMessage : undefined,
      this.#blueprint.platform === "darwin" && !lwcrRefreshed);
    if (finalObserved.launchConstraintViolation) {
      emitDiagnosticEvent("chatgpt_tela_update", "lwcr_resume_step", {
        service, step: "deferred_lwcr", lwcr_stage: finalObserved.launchConstraintStage ?? "none",
        elapsed_ms: Date.now() - resumeStarted, launchd: finalObserved.detail.slice(0, 160),
      });
      const recovery = await recoverLwcr(finalObserved);
      if (recovery === "running") { await this.#ready(service, deadline); return; }
      finalObserved = await this.#waitFor(service, "running", deadline, persistedLwcrMessage);
    }
    if (lwcrRefreshed) {
      emitDiagnosticEvent("chatgpt_tela_update", "lwcr_resume_step", {
        service, step: "running", lwcr_stage: "running", from_stage: "refreshed",
        elapsed_ms: Date.now() - resumeStarted, launchd: finalObserved.detail.slice(0, 160),
      });
    }
    await this.#ready(service, deadline);
  }
}
