import { CliRefusalError, ProfileBrowserInUseError } from "@tela/core";
import { join } from "node:path";
import {
  acquireProductActivity, productActivityPath, releaseProductActivity, withPackagedTransitionOwner,
} from "@tela/product-lifecycle";
import { prepareProfileOwnership } from "../../cli/src/profile-ownership";

import { runPackagedServiceLauncher, verifyInstalledPackage } from "./runtime";
import { regularFile, runPackagedBootstrapCommand, type PackagedBootstrapOptions } from "./bootstrap";

/** Full-only composition of the shared configuration and Desktop setup handlers. */
export async function runWorkBootstrapCommand(args: readonly string[], options: PackagedBootstrapOptions):
  Promise<Awaited<ReturnType<typeof runPackagedBootstrapCommand>> | { setupClosed: boolean; slot: number }> {
  const command = args[0];
  if (command !== "setup") return runPackagedBootstrapCommand(args, options);
  if (!(args.length === 1 || (args.length === 3 && args[1] === "--slot"))) {
    throw new CliRefusalError("usage: setup [--slot <profile>]");
  }
  const slot = args.length === 1 ? 1 : Number(args[2]);
  if (!Number.isSafeInteger(slot) || slot < 1 || slot > 99) throw new CliRefusalError("profile slot must be an integer from 1 to 99");
  const { payloadRoot, paths, ownership, manifest, receipt } = verifyInstalledPackage(options);
  const runtime = manifest.profileRuntime;
  if (!runtime) throw new CliRefusalError("Work setup is not included in this package edition");
  if (!runtime.setupEntrypoint) throw new CliRefusalError("this package has no login setup entrypoint; install a package that includes setup");
  const executable = regularFile(join(payloadRoot, ...runtime.executable.split("/")));
  const entrypoint = regularFile(join(payloadRoot, ...runtime.setupEntrypoint.split("/")));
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
    const launch = { payloadRoot, executable, arguments: [entrypoint], environment: {
      TELA_PROFILE_ROOT: profile.profile.profileRoot,
      TELA_PROFILE_SETUP_SLOT: String(slot), TELA_PROFILE_SETUP_REVEAL: "1",
    } };
    const code = await (options.launchSetup ?? (value => runPackagedServiceLauncher({ launch: value })))(launch);
    if (code === ProfileBrowserInUseError.exitCode) {
      throw new ProfileBrowserInUseError(`ChatGPT profile ${slot} is busy with a running delegation or another login window; try again when it finishes.`);
    }
    if (code !== 0) throw new Error(`profile setup exited with code ${code}`);
  } catch (error) { failure = error; }
  try { releaseProductActivity({ path: activityPath, expected: activity }); }
  catch (error) {
    if (failure) throw new AggregateError([failure, error], "setup failed and its activity lease could not be released");
    throw error;
  }
  if (failure) throw failure;
  return { setupClosed: true, slot };
}
