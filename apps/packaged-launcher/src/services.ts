import { ownedServiceShutdown } from "./service-shutdown";
import { CliRefusalError, diagnosticFailureFields, emitDiagnosticEvent } from "@tela/core";
import {
  PackagedPlatformServiceController, ServiceRegistrationManager, resolveProductPaths, withPackagedTransitionOwner,
  assertNoActivePackagedTransition, isChatExplicitlyStopped, recordChatStopIntent,
  type ProductPathOptions, type ServiceRegistrationCommandRunner, type PackagedServiceControlIdentity, type TelaServiceId,
} from "@tela/product-lifecycle";
import { verifyInstalledPackage } from "./runtime";

function parsePackagedServicesArgs(args: readonly string[]) {
  const action = args[1];
  const atLogin = action === "start" && args.length === 3 && args[2] === "--at-login";
  const selected: "chat" | "gateway" | undefined = args.length === 3 && (args[2] === "chat" || args[2] === "gateway") ? args[2] : undefined;
  const restart = selected !== undefined && action === "restart";
  if (args[0] !== "services" || !((action === "start" || action === "stop") && (args.length === 2 || selected || atLogin) || restart)) {
    throw new CliRefusalError("usage: services <start|stop> [chat|gateway] | services restart <chat|gateway>");
  }
  return { action: action as "start" | "stop" | "restart", atLogin, selected, restart };
}

/** UI and CLI service controls share receipt, registration and platform lifecycle proof. */
async function runPackagedServicesOwned(args: readonly string[], input: {
  readonly payloadRoot: string;
  readonly launcherExecutablePath?: string;
  readonly pathOptions?: ProductPathOptions;
  readonly runner?: ServiceRegistrationCommandRunner;
  readonly waitUntilReady?: (service: TelaServiceId, timeoutMs: number) => Promise<void>;
  readonly shutdownService?: (service: TelaServiceId) => Promise<void>;
}, lazyChatStart = false) {
  const { action, atLogin, selected, restart } = parsePackagedServicesArgs(args);
  const { ownership, manifest, paths } = verifyInstalledPackage(input);
  const manifestServices = Object.keys(manifest.services) as TelaServiceId[];
  const requestedServices: readonly TelaServiceId[] = selected ? [selected] : manifest.edition === "chat"
    ? action === "start" ? ["chat"] : manifestServices : manifestServices;
  const selectedServices = atLogin && isChatExplicitlyStopped(paths, ownership.installId)
    ? requestedServices.filter(service => service !== "chat") : requestedServices;
  const platform = input.pathOptions?.platform ?? process.platform;
  if (platform !== "darwin" && platform !== "linux" && platform !== "win32") {
    throw new Error("installed service control is unavailable on this platform");
  }
  const blueprint: PackagedServiceControlIdentity = {
    platform,
    paths,
    services: selectedServices.map(service => {
      const resource = ownership.resources.find(resource => resource.id === `${service}-service`);
      if (resource?.kind !== "service-registration" || resource.owner !== service) {
        throw new Error(`installed ${service} registration is missing; services preserved`);
      }
      return { service, resource };
    }),
  };
  const manager = new ServiceRegistrationManager({
    ...(input.runner ? { runner: input.runner } : {}), platform: blueprint.platform,
  });
  // Prove all registrations before the first mutation; a foreign registration
  // must not turn a multi-service request into a partially applied operation.
  for (const entry of blueprint.services) {
    if (await manager.observe(entry.resource, ownership) !== "owned") {
      throw new Error(`installed ${entry.service} registration ownership could not be verified; services preserved`);
    }
  }
  const shutdown = ownedServiceShutdown(ownership.installId, resolveProductPaths(input.pathOptions));
  const controller = new PackagedPlatformServiceController({
    blueprint, shutdownService: input.shutdownService ?? shutdown,
    prepareShutdownService: input.shutdownService ? undefined : shutdown.prepare,
    waitUntilReady: input.waitUntilReady ?? (input.shutdownService ? undefined : shutdown.ready),
    ...(lazyChatStart && !input.shutdownService ? { verifyStoppedService: shutdown.verifyStopped } : {}),
    ...(input.runner ? { runner: input.runner } : {}),
  });
  if (lazyChatStart && isChatExplicitlyStopped(paths, ownership.installId)) {
    // A successful explicit start clears this intent. Lazy start cannot.
    throw new LocalMcpStartError("explicitly_stopped", "Chat was explicitly stopped; run services start chat.");
  }
  const services: Array<{ service: "gateway" | "chat"; state: "running" | "stopped" | "failed" }> = [];
  const stopped: TelaServiceId[] = [], restoredServices: TelaServiceId[] = [], restoreFailures: TelaServiceId[] = [];
  const order = (action === "start" ? ["chat", "gateway"] as const : ["gateway", "chat"] as const).filter(service => selectedServices.includes(service));
  if (action !== "start") await controller.prepare(order);
  for (const service of order) {
    try {
      // Re-prove at each mutation as well as during preflight.
      const resource = blueprint.services.find(entry => entry.service === service)!.resource;
      if (await manager.observe(resource, ownership) !== "owned") throw new Error("registration changed");
      const wasRunning = action === "stop" && await controller.inspect(service) === "running";
      if (service === "chat" && action === "stop") recordChatStopIntent(paths, ownership.installId, true);
      if (restart) { await controller.quiesce(service); await controller.resume(service); }
      else if (action === "start") await controller.resume(service);
      else await controller.quiesce(service);
      if (service === "chat" && !lazyChatStart && !atLogin && (restart || action === "start")) {
        recordChatStopIntent(paths, ownership.installId, false);
      }
      if (wasRunning) stopped.push(service);
      services.push({ service, state: action === "start" || restart ? "running" : "stopped" });
    } catch (error) {
      emitDiagnosticEvent("chatgpt_tela_service", "service_control_failed", {
        service, phase: action, ...diagnosticFailureFields(error),
      });
      services.push({ service, state: "failed" });
      if (action === "stop") {
        // A refused/uncertain owner stays untouched. Restore only peers this
        // request successfully stopped; never close later independent peers.
        for (const peer of stopped.reverse()) {
          try {
            await controller.resume(peer); restoredServices.push(peer);
            services.find(row => row.service === peer)!.state = "running";
          }
          catch (failure) {
            restoreFailures.push(peer);
            services.find(row => row.service === peer)!.state = "failed";
            emitDiagnosticEvent("chatgpt_tela_service", "service_restore_failed", {
              service: peer, phase: "restore", ...diagnosticFailureFields(failure),
            });
          }
        }
        break;
      }
    }
  }
  return { action, success: services.every(service => service.state !== "failed"), services,
    ...(action === "stop" ? { restoredServices, restoreFailures } : {}) };
}

export async function runPackagedServicesCommand(args: Parameters<typeof runPackagedServicesOwned>[0], input: Parameters<typeof runPackagedServicesOwned>[1]): ReturnType<typeof runPackagedServicesOwned> {
  parsePackagedServicesArgs(args);
  const { ownership } = verifyInstalledPackage(input);
  const paths = resolveProductPaths(input.pathOptions);
  return withPackagedTransitionOwner({ paths, installId: ownership.installId }, () => runPackagedServicesOwned(args, input));
}

export class LocalMcpStartError extends Error {
  constructor(readonly code: "explicitly_stopped" | "transition_active" | "ownership_unverified" | "start_failed", message: string) {
    super(message);
    this.name = "LocalMcpStartError";
  }
}

/** Explicitly opted-in stdio startup, serialized with service controls and updates. */
export async function startLocalMcpChat(input: Parameters<typeof runPackagedServicesOwned>[1]): Promise<void> {
  const paths = resolveProductPaths(input.pathOptions);
  const admit = () => {
    try { assertNoActivePackagedTransition(paths, "local MCP Chat"); }
    catch { throw new LocalMcpStartError("transition_active", "Local Chat start declined during an installation transition."); }
  };
  admit();
  let installId: string;
  try { installId = verifyInstalledPackage(input).ownership.installId; }
  catch { throw new LocalMcpStartError("ownership_unverified", "Installed Chat ownership could not be verified."); }
  try {
    await withPackagedTransitionOwner({ paths, installId, admission: { requested: "local MCP Chat" } }, async () => {
      admit();
      const result = await runPackagedServicesOwned(["services", "start", "chat"], input, true);
      if (!result.success) throw new LocalMcpStartError("start_failed", "Owned Chat did not become ready.");
    });
  } catch (error) {
    if (error instanceof LocalMcpStartError) throw error;
    admit();
    if (error instanceof Error && error.message.startsWith("another installer owns")) {
      throw new LocalMcpStartError("transition_active", "Local Chat start declined while another lifecycle operation owns the transition.");
    }
    throw new LocalMcpStartError("ownership_unverified", "Installed Chat ownership or stop intent could not be verified.");
  }
}
