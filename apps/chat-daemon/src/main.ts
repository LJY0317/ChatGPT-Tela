import { readTelaEnv } from "@tela/core";
import { emitDiagnosticEvent, observeDaemonUncaughtFailures, reportDaemonFailure } from "@tela/core";
import { waitForChatShutdown } from "./shutdown";
import { runProcessOwnerWorker } from "../../../packages/chat-service/src/process-owner-worker";
import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import {
  chatApprovedRootsFingerprint,
  createChatToolRuntime,
  readChatApprovedRootsConfig,
  startChatService,
  userShellPath,
} from "@tela/chat-service";
import {
  readOwnershipManifest,
  ownedPackagedBinaryResource,
  readPackagedProductManifest,
  resolveProductPaths,
} from "@tela/product-lifecycle";
import {
  removeServiceRuntimeDescriptor,
  writeServiceRuntimeDescriptor,
} from "@tela/service-protocol";

function required(key: string): string {
  const value = readTelaEnv(process.env, key)?.trim();
  if (!value) throw new Error(`Tela Chat daemon requires TELA_${key}`);
  return value;
}

async function main(): Promise<void> {
  if (process.argv.length > 2) throw new Error("Tela Chat daemon accepts no command-line arguments");
  const installId = required("INSTALL_ID");
  const productVersion = readTelaEnv(process.env, "PRODUCT_VERSION")?.trim() || "0.0.0";
  const paths = resolveProductPaths();
  const descriptorPath = join(paths.serviceRuntime("chat"), "descriptor.json");
  const approvedRootsPath = join(paths.configRoot, "chat", "approved-roots-v1.json");
  const roots = readChatApprovedRootsConfig(approvedRootsPath);
  const ownership = readOwnershipManifest(paths.installManifest);
  const ownerWorker = ownership?.installId === installId ? (() => {
    const resource = ownedPackagedBinaryResource(ownership);
    if (!resource) throw Error("the Chat owner-worker package is not installed");
    const manifest = readPackagedProductManifest(resource.path);
    // Only the native resolver expands Windows 8.3 names (RUNNER~1).
    const executable = realpathSync.native(join(resource.path, manifest.services.chat.executable));
    if (realpathSync.native(process.execPath) !== executable) {
      throw new Error("the running Chat executable does not match the installed owner-worker package");
    }
    return { executable, workspaceStorePath: join(paths.serviceState("chat"), "workspaces-v1.json"),
      approvedRootsPath, commandPath: userShellPath() };
  })() : undefined;
  const tools = createChatToolRuntime({
    allowedRoots: roots.roots,
    stateRoot: paths.serviceState("chat"),
    ...(ownerWorker ? { ownerWorker } : {}),
    ownership: { installId, productVersion, manifestPath: paths.installManifest },
  });
  await tools.worktrees?.reconcile();
  const service = await startChatService({ workspacePolicyFingerprint:chatApprovedRootsFingerprint(roots), bearerToken: randomBytes(36).toString("base64url"),
    tools, reloadWorkspacePolicy() {
      const next = readChatApprovedRootsConfig(approvedRootsPath);
      tools.workspaces.applyApprovedRoots(next.roots);
      return chatApprovedRootsFingerprint(next);
    } });
  writeServiceRuntimeDescriptor(descriptorPath, {
    version: 1,
    service: "chat",
    instanceId: service.instanceId,
    installId,
    pid: process.pid,
    endpoint: service.endpoint.href,
    bearerToken: service.bearerToken,
    startedAt: new Date().toISOString(),
  });
  let stopping: Promise<void> | undefined;
  const stop = () => {
    if (!stopping) {
      stopping = (async () => {
        await service.close();
        removeServiceRuntimeDescriptor(descriptorPath, { instanceId: service.instanceId, pid: process.pid, installId });
      })().catch(error => {
        stopping = undefined;
        throw error;
      });
    }
    return stopping;
  };
  await waitForChatShutdown({
    shutdownRequested: service.shutdownRequested,
    signals: process,
    close: stop,
    refused() { emitDiagnosticEvent("tela_chat", "shutdown_incomplete", { reason_class: "local_shutdown_refused" }); },
  });
}

if (!process.argv.includes("--tela-operation-owner-v1")) observeDaemonUncaughtFailures("chat");
const running = process.argv.includes("--tela-operation-owner-v1")
  ? runProcessOwnerWorker()
  : main();
void running.catch(error => {
  if (process.argv.includes("--tela-operation-owner-v1")) {
    console.error("Tela operation owner failed; inspect its private execution evidence.");
    process.exitCode = 1;
    return;
  }
  reportDaemonFailure("chat", error);
  console.error(error);
  process.exitCode = 1;
});
