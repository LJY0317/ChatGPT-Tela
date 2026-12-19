import { CliRefusalError, ProfileBrowserInUseError } from "@tela/core";
import { join } from "node:path";
import {
  acquireProductActivity, prepareOwnedDirectory, productActivityPath, readPackagedProductManifest,
  readOwnershipManifest, releaseProductActivity, resolveProductPaths, withPackagedTransitionOwner,
} from "@tela/product-lifecycle";
import { prepareProfileOwnership } from "../../cli/src/profile-ownership";
import { runWebCli } from "../../cli/src/web-command";
import { launchWebProfileSetup } from "../../cli/src/web-runtime";
import { regularPayloadFile, runPackagedServiceLauncher, verifyInstalledPackage } from "./runtime";
import { regularFile, type PackagedBootstrapOptions } from "./bootstrap";
import { invokeProfileBroker, startProfileBroker } from "../../cli/src/web-broker";

/** Full-only composition. Models/ask/steer/cancel use the bundled runtime; tasks and transcripts remain local reads. */
export async function runPackagedWebCommand(
  args: readonly string[],
  payloadRoot: string,
  connectOptions?: Partial<PackagedBootstrapOptions>,
): Promise<void> {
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
        if (request.providerId === "chatgpt") {
          const { payloadRoot: verifiedRoot, paths, ownership, manifest, receipt } = verifyInstalledPackage(options);
          const runtime = manifest.profileRuntime;
          if (!runtime) throw new CliRefusalError("Work setup is not included in this package edition");
          if (!runtime.setupEntrypoint) throw new CliRefusalError("this package has no login setup entrypoint; install a package that includes setup");
          const executable = regularFile(join(verifiedRoot, ...runtime.executable.split("/")));
          const entrypoint = regularFile(join(verifiedRoot, ...runtime.setupEntrypoint.split("/")));
          const slot = request.profileSlot;
          const activityPath = productActivityPath(paths.runtimeRoot, "profile-setup", String(slot));
          const activity = await withPackagedTransitionOwner({ paths, installId: ownership.installId, admission: { requested: "profile setup" } }, async () => {
            const current = verifyInstalledPackage(options);
            if (current.ownership.installId !== ownership.installId || current.receipt.payloadFingerprint !== receipt.payloadFingerprint) {
              throw Error("Work setup package changed before activity admission");
            }
            return acquireProductActivity({ path: activityPath, installId: ownership.installId, kind: "profile-setup", scope: String(slot) });
          });
          let failure: unknown;
          try {
            const profile = await prepareProfileOwnership({ slot, productPaths: paths, productVersion: ownership.productVersion,
              ...(options.pathOptions?.platform ? { platform: options.pathOptions.platform } : {}),
              ...(options.pathOptions?.home ? { homeDirectory: options.pathOptions.home } : {}),
              environment: options.pathOptions?.environment ?? process.env });
            const launch = { payloadRoot: verifiedRoot, executable, arguments: [entrypoint], environment: {
              TELA_PROFILE_ROOT: profile.profile.profileRoot,
              TELA_PROFILE_SETUP_SLOT: String(slot), TELA_PROFILE_SETUP_REVEAL: "1",
            } };
            const code = await (options.launchSetup ?? (value => runPackagedServiceLauncher({ launch: value })))(launch);
            if (code === ProfileBrowserInUseError.exitCode) {
              throw new ProfileBrowserInUseError(`ChatGPT profile ${slot} is busy with a running delegation or another login window; try again when it finishes.`);
            }
            if (code !== 0) throw new Error(`chatgpt connect exited with code ${code}`);
          } catch (error) { failure = error; }
          try { releaseProductActivity({ path: activityPath, expected: activity }); }
          catch (error) {
            if (failure) throw new AggregateError([failure, error], "chatgpt connect failed and its activity lease could not be released");
            throw error;
          }
          if (failure) throw failure;
          return { setupClosed: true, slot };
        }
        // The shared profile setup bundle owns the isolated Gemini, AI Studio and Claude providers.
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
