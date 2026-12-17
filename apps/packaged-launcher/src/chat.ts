import { CliRefusalError } from "@tela/core";
import { readServiceRuntimeDescriptor } from "@tela/service-protocol";
import { ChatServiceClient, descriptorForService } from "@tela/service-protocol/client";
import { join } from "node:path";
import { manageChatApprovedRoots, chatApprovedRootsFingerprint } from "@tela/chat-service";
import { prepareOwnedDirectory, withPackagedTransitionOwner, type ProductPathOptions } from "@tela/product-lifecycle";
import { verifyInstalledPackage } from "./runtime";

export async function runPackagedChatCommand(args: readonly string[], input: {
  readonly payloadRoot: string;
  readonly launcherExecutablePath?: string;
  readonly pathOptions?: ProductPathOptions;
}) {
  const action = args[1];
  if (args[0] !== "chat" || !(action === "roots" || action === "apply-roots" || action === "allow-root" || action === "disallow-root")
    || (action === "roots" || action === "apply-roots" ? args.length !== 2 : args.length !== 4 || args[2] !== "--path")) {
    throw new CliRefusalError("usage: chat <roots|apply-roots> | chat <allow-root|disallow-root> --path <folder>");
  }
  const { paths, ownership } = verifyInstalledPackage(input);
  const manage = async () => {
    if (action === "allow-root" || action === "disallow-root") {
      await prepareOwnedDirectory({ manifestPath: paths.installManifest,
        installId: ownership.installId, productVersion: ownership.productVersion,
        resource: { kind: "directory", id: "product-config", owner: "product", path: paths.configRoot, dataClass: "config" } });
    }
    const config = manageChatApprovedRoots(join(paths.configRoot, "chat", "approved-roots-v1.json"),
      action === "apply-roots" ? "roots" : action, args[3]);
    let applied = false;
    try {
      const descriptor = readServiceRuntimeDescriptor(join(paths.serviceRuntime("chat"), "descriptor.json"));
      if (descriptor?.installId === ownership.installId && descriptor.service === "chat") {
        const client = new ChatServiceClient(descriptorForService(descriptor, "chat"));
        try {
          const fingerprint = await client.workspacePolicyFingerprint(AbortSignal.timeout(3_000), action === "apply-roots" ? "POST" : "GET");
          applied = fingerprint === chatApprovedRootsFingerprint(config);
        } finally { await client.close(); }
      }
    } catch { /* Saved roots remain pending until the running service confirms them. */ }
    return { roots: config.roots, applied };
  };
  return action === "roots" ? manage() : withPackagedTransitionOwner({ paths, installId: ownership.installId }, manage);
}
