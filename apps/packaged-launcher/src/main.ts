import { CliRefusalError, readTelaEnv } from "@tela/core";
import { reportCliError } from "./cli-error";
import { ApplicationUpdateRecoveryError, restoreMissingApplicationSource, reviewMissingApplicationSource, runApplicationUpdate } from "./application-update";
import { diagnosePublicIngress, SystemTailscaleCommandRunner } from "@tela/tailscale-ingress";
import { probePublicMcp } from "@tela/gateway";
import { readProductConfig } from "@tela/product-config";
import { resolveProductPaths, PackagedServiceShutdownNotStartedError, readPackagedProductManifest, packagedProductManifestPath } from "@tela/product-lifecycle";
import { existsSync } from "node:fs";
import { readServiceRuntimeDescriptor } from "@tela/service-protocol";
import { runWorkMaintenanceCommand } from "./work-maintenance";
import { LocalServiceClient, ServiceShutdownNotStartedError } from "@tela/service-protocol/client";
import { PRODUCT_BRAND, writeDiagnosticIncident, type StructuralDiagnosticEvent } from "@tela/core";
import { join } from "node:path";
import {
  verifyInstalledPackage,
  payloadRootForLauncherExecutable,
  resolvePackagedMenuBarLaunch,
  runPackagedServiceLauncher,
} from "./runtime";
import { runIndependentLifecycleProcess } from "./lifecycle-process";

import { openMaintenanceWindow, cleanupMaintenanceWindow } from "./maintenance";
import { runSharedPackagedCommand } from "./shared-cli";
import { runPackagedWebCommand } from "./web";
import { WEB_USAGE } from "../../cli/src/web-command";
import { AGENT_USAGE, runAgentCli } from "../../cli/src/agent-command";
import { agentConversationsPath, readAgentConversations } from "../../cli/src/agent-cleanup";
import { readCliVersions } from "../../cli/src/agent-models";
import { BUG_USAGE } from "../../cli/src/bug-command";

const USAGE = `${PRODUCT_BRAND.name} packaged runtime

Usage:
  tela --version
  tela configure --file <product-config.json>
  tela configure --stdin [--if-missing]
  tela ingress status --public [--public-dns-url <DNS-JSON-URL>]
  tela remote-mcp <status|disable>
  tela remote-mcp enable [--allow-unauthenticated-development]
  tela services <start|stop>
  tela services start chat
  tela services stop chat
  tela services restart chat
  tela services <start|stop|restart> gateway
  tela chat <roots|apply-roots>
  tela local-mcp [config|doctor|probe] [--permission full|files|read-only]
  tela local-mcp [config] --auto-start [--permission full|files|read-only]
  tela local-mcp [package <destination>|register|status]
  tela mcp-names [device <auto|none|name>|local-suffix <true|false>]
${WEB_USAGE.map(usage => `  tela ${usage}`).join("\n")}
${AGENT_USAGE.map(usage => `  tela ${usage}`).join("\n")}
  tela chat <allow-root|disallow-root> --path <folder>
  tela install (--dry-run | --apply) [--payload <package-directory>]
  tela repair  (--dry-run | --apply) [--payload <package-directory>]
  tela upgrade (--dry-run | --apply) [--payload <package-directory>]
  tela cancel-upgrade (--dry-run | --apply) --payload <source-package-directory>
  tela uninstall (--dry-run | --apply) [--remove-data]
  tela diagnostics [list|decisions|inspect|record|activity|capture]
  tela ${BUG_USAGE}

The package directory defaults to the directory containing this launcher. Use --dry-run before --apply.

Internal runtime commands:
  tela service <gateway|chat>
  tela menu-bar
  tela maintenance-open [--payload <repair-package>]
  tela application-update review-source --payload <previous-app>
`;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const launcherRoot = payloadRootForLauncherExecutable();
  if (existsSync(packagedProductManifestPath(launcherRoot)) && readPackagedProductManifest(launcherRoot).edition === "chat") {
    await runSharedPackagedCommand(args, "chat");
    return;
  }
  if (args[0] === "application-update" && args[1] === "review-source") {
    if (args.length !== 4 || args[2] !== "--payload" || !args[3]) {
      throw new CliRefusalError("usage: application-update review-source --payload <previous-app>");
    }
    process.stdout.write(JSON.stringify(reviewMissingApplicationSource({ payloadRoot: args[3] })) + "\n");
    return;
  }
  if (args[0] === "application-update") {
    if (readTelaEnv(process.env, "DIAGNOSTIC_FILE") === undefined) process.env.TELA_DIAGNOSTIC_FILE = join(resolveProductPaths().logsRoot, "update.diagnostics.jsonl");
  }
  if (args[0] === "application-update" && args[1] !== "wait" && readTelaEnv(process.env, "LIFECYCLE_WORKER") !== "1") {
    const result = await runIndependentLifecycleProcess({ executable: process.execPath,
      arguments: !args.includes("--payload") ? [...args, "--payload", payloadRootForLauncherExecutable()] : args,
    });
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    process.exitCode = result.code;
    return;
  }
  if (args[0] === "application-update" && args[1] === "restore-source") {
    if (args.length !== 4 || args[2] !== "--payload" || !args[3]) {
      throw new CliRefusalError("usage: application-update restore-source --payload <previous-app>");
    }
    process.stdout.write(JSON.stringify(await restoreMissingApplicationSource({ payloadRoot: args[3] })) + "\n");
    return;
  }
  if (args[0] === "application-update") {
    const workAction = args.includes("--interrupt-work") ? "interrupt-work" : undefined;
    if (workAction) args.splice(args.indexOf("--interrupt-work"), 1);
    const action = args[1], payloadIndex = args.indexOf("--payload"), targetIndex = args.indexOf("--target-build");
    if (!(action === "wait" || action === "prepare" || action === "finish" || action === "cancel") || payloadIndex < 0 || !args[payloadIndex + 1]
      || args.length !== (action === "prepare" ? 6 : 4) || (action === "prepare" && (targetIndex < 0 || !args[targetIndex + 1]))
      || workAction && action !== "prepare") {
      throw new CliRefusalError("usage: application-update <wait|prepare --target-build N [--interrupt-work]|finish|cancel> --payload app");
    }
    // Unlike the independently owned prepare/finish/cancel worker, wait is
    // purely observational and has no purpose after its UI owner's stdin
    // pipe closes. Abort only its in-flight readiness request on EOF.
    const observation = action === "wait" ? new AbortController() : undefined;
    const ownerClosed = () => observation?.abort();
    if (observation) {
      process.stdin.once("end", ownerClosed);
      process.stdin.resume();
    }
    try {
      const result = await runApplicationUpdate(action, { payloadRoot: args[payloadIndex + 1]!,
        ...(workAction ? { workAction } : {}),
        ...(targetIndex >= 0 ? { targetBuild: args[targetIndex + 1]! } : {}),
        ...(observation ? { waitSignal: observation.signal, hasActiveAgent: () => {
          return readAgentConversations(agentConversationsPath(resolveProductPaths())).some(item => item.status === "running");
        } } : {}) });
      process.stdout.write(JSON.stringify(result) + "\n");
    } catch (error) {
      if (observation?.signal.aborted) return; // UI departed; no update action or fatal diagnostic.
      if (error instanceof ApplicationUpdateRecoveryError) {
        process.stdout.write(JSON.stringify({ ready: false, recoveryPending: true }) + "\n");
        throw error; // Preserve nonzero exit and the original failure for CLI callers.
      }
      if (!(error instanceof PackagedServiceShutdownNotStartedError)) throw error;
      process.stdout.write(JSON.stringify({ prepared: false, blockedService: error.service,
        ...(error.cause instanceof ServiceShutdownNotStartedError && error.cause.reason ? { blockedReason: error.cause.reason } : {}) }) + "\n");
    } finally {
      if (observation) {
        process.stdin.off("end", ownerClosed);
        process.stdin.pause();
      }
    }
    return;
  }
  if (args[0] === "ingress") {
    if (args[1] !== "status" || args[2] !== "--public"
      || !(args.length === 3 || args.length === 5 && args[3] === "--public-dns-url")) {
      throw new CliRefusalError("usage: ingress status --public [--public-dns-url <DNS-JSON-URL>]");
    }
    const paths = resolveProductPaths();
    const config = readProductConfig(join(paths.configRoot, "product-v1.json"));
    if (config.exposure.authentication === "oauth") {
      if (args[4] && args[4] !== "https://dns.google/resolve") throw Error("OAuth diagnostics use the owning Gateway's public DNS probe");
      const { ownership } = verifyInstalledPackage({ payloadRoot: launcherRoot });
      const descriptor = readServiceRuntimeDescriptor(join(paths.serviceRuntime("gateway"), "descriptor.json"));
      if (!descriptor || descriptor.service !== "gateway" || descriptor.installId !== ownership.installId) {
        process.stdout.write(JSON.stringify({ state: "unavailable", cause: "gateway-owner-unavailable", authentication: "oauth" }) + "\n");
        return;
      }
      const observed = await new LocalServiceClient(descriptor).ingressStatus(AbortSignal.timeout(30_000), { publicTransport: true });
      process.stdout.write(JSON.stringify({ state: observed.availability, cause: observed.cause, detail: observed.detail, authentication: "oauth",
        ...(observed.nextAction ? { nextAction: observed.nextAction } : {}) }) + "\n");
      return;
    }
    const result = await diagnosePublicIngress(new URL(config.exposure.publicUrl), args[4] ?? "https://dns.google/resolve",
      config.exposure.kind === "tailscale-funnel" ? new SystemTailscaleCommandRunner(config.exposure.tailscaleCli) : undefined, {
        verify: (fetch, signal) => probePublicMcp(new URL(config.exposure.publicUrl), signal, fetch, true),
      });
    const observedAt = new Date().toISOString();
    const relays = Array.isArray(result.relays) ? result.relays : [];
    const timeline: StructuralDiagnosticEvent[] = relays.map(row => ({ ts: observedAt, event: "chatgpt_tela_ingress",
      stage: row.state === "unavailable" ? "public_relay_failed" : "public_relay_observed",
      phase: String(row.stage), relay_index: Number(row.index), tcp_connected: Boolean(row.tcpConnected),
      tls_connected: Boolean(row.tlsConnected), duration_ms: Number(row.durationMs),
      ...(row.errorCode ? { failure_class: String(row.errorCode).toLowerCase() } : {}),
      ...(typeof row.httpStatus === "number" ? { http_status: row.httpStatus } : {}),
    }));
    if (result.localIngress) timeline.push({ ts: observedAt, event: "chatgpt_tela_ingress", stage: "local_ingress_counter_observed",
      observed: result.localIngress.observed,
      ...(result.localIngress.before !== undefined ? { count_before: result.localIngress.before } : {}),
      ...(result.localIngress.after !== undefined ? { count_after: result.localIngress.after } : {}),
      ...(result.localIngress.delta !== undefined ? { count_delta: result.localIngress.delta } : {}),
      ...(result.localIngress.counterResetObserved !== undefined ? { counter_reset_observed: result.localIngress.counterResetObserved } : {}),
    });
    timeline.push({ ts: observedAt, event: "chatgpt_tela_ingress", stage: "public_ingress_probe",
      phase: String(result.stage ?? "http"), state: String(result.state), relay_count: relays.length,
      mcp_observed: result.mcpContract !== "not-probed", mcp_verified: result.mcpContract === "verified" });
    const ref = writeDiagnosticIncident(join(paths.logsRoot, "diagnostics"), {
      stage: "public_ingress_probe", observedAt, timeline,
    });
    process.stdout.write(`${JSON.stringify({ ...result, ref }, null, 2)}\n`);
    return;
  }
  if (await runSharedPackagedCommand(args, "full", { maintenance: runWorkMaintenanceCommand,
    web: webArgs => runPackagedWebCommand(webArgs, launcherRoot),
    agent: agentArgs => runAgentCli(agentArgs, { paths: resolveProductPaths(), cliVersions: readCliVersions }) })) return;
  if (args[0] === "maintenance-open") {
    process.stdout.write(`${JSON.stringify(await openMaintenanceWindow(payloadRootForLauncherExecutable(), process.execPath, args.slice(1)))}\n`);
    return;
  }
  if (args[0] === "maintenance-cleanup" && args.length === 3 && args[1] === "--workspace") {
    cleanupMaintenanceWindow(args[2]!);
    return;
  }
  if (args.length === 0 || (args.length === 1 && (args[0] === "--help" || args[0] === "-h"))) {
    process.stdout.write(USAGE);
    return;
  }
  if (args.length !== 1 || args[0] !== "menu-bar") throw new CliRefusalError(`unknown command: ${args[0]}. Use tela --help`);
  process.exitCode = await runPackagedServiceLauncher({ launch: resolvePackagedMenuBarLaunch({
    payloadRoot: payloadRootForLauncherExecutable(), launcherExecutablePath: process.execPath,
  }) });
}

void main().catch(error => {
  process.exitCode = reportCliError(error);
});
