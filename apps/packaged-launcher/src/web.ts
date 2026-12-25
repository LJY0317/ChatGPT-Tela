import { CliRefusalError } from "@tela/core";
import {
  prepareOwnedDirectory, readPackagedProductManifest, readOwnershipManifest, resolveProductPaths, withPackagedTransitionOwner,
} from "@tela/product-lifecycle";
import { runWebCli } from "../../cli/src/web-command";
import { launchWebProfileSetup } from "../../cli/src/web-runtime";
import { regularPayloadFile, verifyInstalledPackage } from "./runtime";
import type { PackagedBootstrapOptions } from "./bootstrap";
import { runPackagedRemoteMcpCommand } from "./remote-mcp";
import { listChatProcesses, openChatWorkspace } from "./maintenance";
import { invokeProfileBroker, startProfileBroker } from "../../cli/src/web-broker";

/** Full-only composition. Models/ask/steer/cancel use the bundled runtime; tasks and transcripts remain local reads. */
export async function runPackagedWebCommand(
  args: readonly string[],
  payloadRoot: string,
  connectOptions?: Partial<PackagedBootstrapOptions>,
): Promise<void> {
  await runWebCli(args, {
    listRunningCommands: () => listChatProcesses(),
    openWorkspace: async path => {
      const remote = await runPackagedRemoteMcpCommand(["remote-mcp", "status"], { payloadRoot });
      if (remote.desiredAdmission !== "allowed") throw new Error("Tela Remote is off or not set up on this computer (tela remote-mcp status)");
      return openChatWorkspace(path);
    },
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
      async connect(request) {
        const options: PackagedBootstrapOptions = { ...connectOptions, payloadRoot };
        // Provider setup writes Web settings and profiles under the config
        // root. Claim it first, as Chat does, so a Web-first install does not
        // leave an unmarked root that later blocks Remote configuration.
        const installed = verifyInstalledPackage(options);
        await withPackagedTransitionOwner({ paths: installed.paths, installId: installed.ownership.installId,
          admission: { requested: "profile setup" } }, () => prepareOwnedDirectory({
          manifestPath: installed.paths.installManifest, installId: installed.ownership.installId,
          productVersion: installed.ownership.productVersion,
          resource: { kind: "directory", id: "product-config", owner: "product", path: installed.paths.configRoot, dataClass: "config" },
        }));
        // The shared profile setup bundle owns the isolated Gemini and AI Studio providers.
        const runtime = readPackagedProductManifest(payloadRoot).profileRuntime;
        if (!runtime?.geminiSetupEntrypoint) throw new CliRefusalError("This package has no Web connect runtime");
        process.exitCode = await launchWebProfileSetup(
          regularPayloadFile(payloadRoot, runtime.executable, "packaged Electron executable"),
          regularPayloadFile(payloadRoot, runtime.geminiSetupEntrypoint, "packaged profile setup entrypoint"),
          ["--provider", request.providerId, "--slot", String(request.profileSlot)]);
      },
    },
  });
}
