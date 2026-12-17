import { join } from "node:path";
import { PACKAGED_TRANSITION_TIMEOUT_MS, PackagedServiceShutdownNotStartedError, type ProductPaths, type TelaServiceId } from "@tela/product-lifecycle";
import { LocalServiceSupervisor } from "@tela/service-supervisor";
import { ChatServiceClient, descriptorForService, ServiceShutdownNotStartedError } from "@tela/service-protocol/client";

/** A running OS registration must have authenticated runtime authority before stopping it.
 * Missing/unreachable descriptors never authorize platform kill/stop fallback.
 */
export function ownedServiceShutdown(installId: string, paths: ProductPaths) {
  const supervisor = new LocalServiceSupervisor({ installId });
  const shutdown = async (service: TelaServiceId): Promise<void> => {
    try {
      const stopped = await supervisor.shutdown({ service, descriptorPath: join(paths.serviceRuntime(service), "descriptor.json") });
      if (!stopped) throw new Error(`running ${service} service has no authenticated runtime; preserve it and inspect its state`);
    } catch (error) {
      if (error instanceof ServiceShutdownNotStartedError) throw new PackagedServiceShutdownNotStartedError(service, { cause: error });
      throw error;
    }
  };
  const prepare = async (service: TelaServiceId): Promise<void> => {
    const current = await supervisor.current({ service, descriptorPath: join(paths.serviceRuntime(service), "descriptor.json"),
      shutdownReadiness: true, requestTimeoutMs: PACKAGED_TRANSITION_TIMEOUT_MS });
    if (!current || current.status.state !== "ready") throw new Error(`${service} runtime is not ready for maintenance`);
    if (current.status.shutdownReadiness === "blocked") {
      throw new PackagedServiceShutdownNotStartedError(service, {
        cause: new ServiceShutdownNotStartedError("work_not_ready"),
      });
    }
    // The owner repeats admission on actual shutdown; work can begin after preflight.
  };
  return Object.assign(shutdown, {
    async verifyStopped(service: TelaServiceId): Promise<void> {
      const descriptorPath = join(paths.serviceRuntime(service), "descriptor.json");
      if (await supervisor.current({ service, descriptorPath })) {
        throw Error(`${service} has a live runtime outside its stopped registration; reconcile it before edition migration`);
      }
    },
    async ready(service: TelaServiceId, timeoutMs: number): Promise<void> {
      await supervisor.waitUntilReady({ service, timeoutMs,
        descriptorPath: join(paths.serviceRuntime(service), "descriptor.json") });
    },
    async wait(service: TelaServiceId, signal?: AbortSignal): Promise<void> {
      signal?.throwIfAborted();
      const current = await supervisor.current({ service, descriptorPath: join(paths.serviceRuntime(service), "descriptor.json") });
      if (!current || current.status.state !== "ready") throw new Error(`${service} runtime is not ready for maintenance`);
      signal?.throwIfAborted();
      try {
        if (service === "chat") await new ChatServiceClient(descriptorForService(current.descriptor, "chat")).waitForShutdownReadiness(signal);
        else await prepare(service);
      } catch (error) {
        if (error instanceof ServiceShutdownNotStartedError) throw new PackagedServiceShutdownNotStartedError(service, { cause: error });
        throw error;
      }
    },
    prepare,
  });
}
