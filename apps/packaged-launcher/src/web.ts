import { CliRefusalError } from "@tela/core";
import { readPackagedProductManifest, readOwnershipManifest, resolveProductPaths } from "@tela/product-lifecycle";
import { runWebCli } from "../../cli/src/web-command";
import { launchWebProfileSetup } from "../../cli/src/web-runtime";
import { regularPayloadFile, verifyInstalledPackage } from "./runtime";
import { invokeProfileBroker, startProfileBroker } from "../../cli/src/web-broker";

/** Full-only composition. Models/ask/steer/cancel use the bundled runtime; tasks and transcripts remain local reads. */
export async function runPackagedWebCommand(args: readonly string[], payloadRoot: string): Promise<void> {
  await runWebCli(args, {
    broker: async (scope, message) => {
      const owner = readOwnershipManifest(resolveProductPaths().installManifest);
      if (!owner) throw new CliRefusalError("packaged launcher requires an installed ownership manifest");
      const version = readPackagedProductManifest(payloadRoot).productVersion;
      if (owner.productVersion !== version) throw new CliRefusalError("installed Web broker version does not match the package");
      return invokeProfileBroker(scope, message, async selected => {
      const { ownership, manifest } = verifyInstalledPackage({ payloadRoot });
      const runtime = manifest.profileRuntime;
      if (!runtime?.webEntrypoint) throw new CliRefusalError("This package has no Web broker runtime");
      await startProfileBroker(
        regularPayloadFile(payloadRoot, runtime.executable, "packaged Electron executable"),
        regularPayloadFile(payloadRoot, runtime.webEntrypoint, "packaged Web entrypoint"),
        selected, { installId: ownership.installId, version: manifest.productVersion });
      }, undefined, { installId: owner.installId, version });
    },
    handlers: {
      async profileSetup(request) {
        // The shared profile setup bundle owns the isolated Gemini, AI Studio and Claude providers.
        const runtime = readPackagedProductManifest(payloadRoot).profileRuntime;
        if (!runtime?.geminiSetupEntrypoint) throw new CliRefusalError("This package has no profile setup runtime");
        process.exitCode = await launchWebProfileSetup(
          regularPayloadFile(payloadRoot, runtime.executable, "packaged Electron executable"),
          regularPayloadFile(payloadRoot, runtime.geminiSetupEntrypoint, "packaged profile setup entrypoint"),
          ["--provider", request.providerId, "--slot", String(request.profileSlot)]);
      },
    },
  });
}
