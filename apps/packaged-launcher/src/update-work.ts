import { join } from "node:path";
import type { ProductPaths, TelaServiceId } from "@tela/product-lifecycle";
import { LocalServiceSupervisor } from "@tela/service-supervisor";
import { ChatServiceClient, descriptorForService } from "@tela/service-protocol/client";
import { emitDiagnosticEvent } from "@tela/core";

/** Explicit user consent interrupts only Tela-owned work. */
export async function settleOwnedUpdateWork(installId: string, paths: ProductPaths, running: readonly TelaServiceId[]) {
  const supervisor = new LocalServiceSupervisor({ installId });
  for (const service of running.filter(id => id === "chat")) {
    const current = await supervisor.current({ service, descriptorPath: join(paths.serviceRuntime(service), "descriptor.json") });
    if (!current || current.status.state !== "ready") throw Error(`${service} is unavailable for task cancellation`);
    let count = 0;
    const client = new ChatServiceClient(descriptorForService(current.descriptor, "chat"));
    for (const process of await client.maintenanceProcesses()) {
      await client.call("cancel_process", { workspace_id: process.workspaceId, operation_id: process.operationId });
      count++;
    }
    emitDiagnosticEvent("chatgpt_tela_update", "work_interruption_requested", { service, count });
  }
}
