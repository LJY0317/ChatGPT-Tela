import { createComposerDraftOwner } from "@tela/browser-host";
import { join } from "node:path";
import { app, BrowserWindow, screen, WebContentsView } from "electron";
import { FileTranscriptArchive, isWebProviderId } from "@tela/web-delegation-core";
import { configureProductBrowserStorage } from "@tela/electron-host";
import { isCliRefusalError, ProfileBrowserInUseError } from "@tela/core";
import { acquireProductActivity, assertNoActivePackagedTransition, productActivityPath, readOwnershipManifest,
  releaseProductActivity, resolveProductPaths, withPackagedTransitionOwner } from "@tela/product-lifecycle";
import { createElectronWebRuntime, createProfileWebHost, loadWebDelegationConfig, resolveWebProfile, ProfileInputGate, serializeWebPreparation } from "./web-runtime";
import { bindProfileBrokerShutdown, serveProfileBroker } from "./web-broker";
import { openWebInspectionWindow } from "./web-inspection-window";
import { ignoreBrokenPipe, writeStreamIgnoringBrokenPipe } from "./web-runtime-output";

app.on("window-all-closed", () => {});
ignoreBrokenPipe(process.stdout);
ignoreBrokenPipe(process.stderr);

async function main() {
  const [command, providerId, slot, installId, version] = process.argv.slice(2);
  const profileSlot = Number(slot);
  if (command !== "broker" || !isWebProviderId(providerId) || !Number.isSafeInteger(profileSlot)
    || profileSlot < 1 || profileSlot > 99 || Boolean(installId) !== Boolean(version)) throw Error("Invalid internal Web broker launch");
  // The Electron storage path and singleton must be chosen before readiness,
  // even if the installed activity admission below needs asynchronous I/O.
  configureProductBrowserStorage(app, resolveWebProfile(providerId, profileSlot).userDataDir);
  const paths = resolveProductPaths();
  // The broker outlives the CLI that started it and serves every caller of
  // the profile, so its evidence goes to the product's bounded web log, not
  // to whichever caller happened to start it.
  if (installId) process.env.TELA_DIAGNOSTIC_FILE = join(paths.logsRoot, "web.diagnostics.jsonl");
  const scope = { providerId, profileSlot };
  const activityPath = productActivityPath(paths.runtimeRoot, "web-broker", providerId + "-" + profileSlot);
  let releaseActivity: (() => void) | undefined;
  let host: Awaited<ReturnType<typeof createProfileWebHost>> | undefined;
  // Like profile setup, the transition lock covers only the activity
  // admission. Holding it while the browser starts made a broker of another
  // profile that started at the same time fail as "another installer".
  const admit = async () => {
    assertNoActivePackagedTransition(paths, "Web delegation");
    const owner = readOwnershipManifest(paths.installManifest);
    if (!owner || owner.installId !== installId || owner.productVersion !== version) throw Error("Installed Web broker build changed before startup");
    const activity = acquireProductActivity({ path: activityPath, installId: owner.installId, kind: "web-broker", scope: providerId + "-" + profileSlot });
    releaseActivity = () => releaseProductActivity({ path: activityPath, expected: activity });
  };
  try {
    if (installId) await withPackagedTransitionOwner({ paths, installId, admission: { requested: "Web delegation" } }, admit);
    host = await createProfileWebHost(providerId, profileSlot, { app, BrowserWindow, screen });
    const physical = host!;
    if (process.platform === "darwin") app.dock?.hide();
    const input = new ProfileInputGate();
    const archive = new FileTranscriptArchive();
    const broker = await serveProfileBroker({
      scope, ...(installId && version ? { installation: { installId, version } } : {}), config: () => loadWebDelegationConfig(paths), archive,
      runtime: (signal, progress, onActivity) => async request => input.run(async () => {
        const owner = createComposerDraftOwner();
        try {
          const runtime = serializeWebPreparation(await owner.run(() =>
            createElectronWebRuntime(request, { host: physical, input, signal, progress, archive, ...(onActivity ? { onActivity } : {}) })), input);
          return { ...runtime, async close() { try { await runtime.close(); } finally { owner.release(); } } };
        } catch (error) { owner.release(); throw error; }
      }),
      inspect: (url, opts) => openWebInspectionWindow({ BrowserWindow, WebContentsView,
        profile: resolveWebProfile(providerId, profileSlot), url,
        title: opts?.title ?? `Tela ${providerId} Profile ${profileSlot} Inspect`,
        ...(opts?.notice ? { notice: opts.notice } : {}),
        ...(opts?.onUrlChange ? { onUrlChange: opts.onUrlChange } : {}) }),
      close: () => physical.close(),
    });
    const unbind = bindProfileBrokerShutdown(app, broker);
    try {
      await writeStreamIgnoringBrokenPipe(process.stdout, "ready\n");
      await broker.closed;
    } finally { unbind(); }
    return 0;
  } finally {
    try { await host?.close(); } finally { releaseActivity?.(); }
  }
}

void main().then(() => app.quit(), async error => {
  const line = error instanceof ProfileBrowserInUseError ? "busy"
    : isCliRefusalError(error) ? `refusal:${error.message}`
    : error instanceof Error ? error.message : String(error);
  await writeStreamIgnoringBrokenPipe(process.stdout, `${line}\n`);
  app.exit(1);
});
