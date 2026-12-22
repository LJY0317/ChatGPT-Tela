import { join } from "node:path";
import {
  bindChatGptTelaAccount, configureProductBrowserStorage, loadElectronProfileSetupConfig,
  ProfileBrowserInUseError, resolveChatGptTelaBrowserProfile, startElectronProfileSetupRuntime,
} from "@tela/chatgpt-profile";
import { app, BrowserWindow, dialog, Menu } from "electron";
import { PRODUCT_BRAND } from "@tela/core";
import { resolveProductPaths } from "@tela/product-lifecycle";
import { activateWebProfileOnVerifiedSignIn } from "@tela/web-delegation-core";
import { createSetupCompletion } from "./completion";

async function main(): Promise<void> {
  const config = loadElectronProfileSetupConfig();
  configureProductBrowserStorage(app, config.browserUserDataDir);
  const profile = resolveChatGptTelaBrowserProfile({ slot: config.slot, profileRoot: config.profileRoot });
  const runtime = await startElectronProfileSetupRuntime(config);
  try {
    const surface = await runtime.openProfileSetupSurface({ reveal: config.revealWhenReady });
    const verify = async () => {
      const observed = await surface.probeChatGptProfile(AbortSignal.timeout(30_000));
      bindChatGptTelaAccount(profile, observed.account.accountFingerprint);
    };
    const activateProvider = async () => {
      await activateWebProfileOnVerifiedSignIn(join(resolveProductPaths().configRoot, "web-delegation.json"), "chatgpt", config.slot);
    };
    if (!config.revealWhenReady) {
      await verify();
      await activateProvider();
      process.stdout.write(`${JSON.stringify({ stage: "profile-setup", slot: config.slot,
        profileId: config.profileId, readiness: "proven", accountBinding: "verified", setupBrowser: "not-needed" })}\n`);
      await runtime.stop();
      app.quit();
      return;
    }
    // Show login immediately. A human chooses when to prove readiness; no background polling.
    let exiting = false;
    const completion = createSetupCompletion({ verify, onVerified: activateProvider, close: () => runtime.stop(),
      exit: code => {
        exiting = true;
        process.stdout.write(`${JSON.stringify({ stage: "profile-setup-complete", slot: config.slot,
          profileId: config.profileId, readiness: code === 0 ? "proven" : "cancelled",
          ...(code === 0 ? { accountBinding: "verified" } : {}) })}\n`);
        if (code === 0) app.quit();
        else app.exit(code);
      },
      needsLogin: async () => {
        await dialog.showMessageBox({ type: "info", title: "Finish ChatGPT setup",
          message: "ChatGPT login couldn't be verified yet",
          detail: "Complete login in this window, then choose Finish setup again. Your login window will stay open.",
          buttons: ["Continue setup"] });
      },
    });
    const perform = (action: () => Promise<void>) => {
      void action().catch(() => {
        // Cleanup failure is not a successful setup. Exit releases the launcher activity lease.
        exiting = true;
        app.exit(1);
      });
    };
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { label: `${PRODUCT_BRAND.name} Setup`, submenu: [
        { label: "Finish setup", accelerator: "CmdOrCtrl+Return", click: () => perform(completion.finish) },
        { label: "Cancel setup", click: () => perform(completion.cancel) },
        { type: "separator" }, { role: "quit" },
      ] },
      { role: "editMenu" },
    ]));
    // Closing this owned browser verifies while its surface still exists. Never intercept other apps.
    for (const window of BrowserWindow.getAllWindows()) {
      window.on("close", event => { if (!exiting) { event.preventDefault(); perform(completion.finish); } });
    }
    app.on("before-quit", event => { if (!exiting) { event.preventDefault(); perform(completion.cancel); } });
    process.once("SIGINT", () => perform(completion.finish));
    process.once("SIGTERM", () => perform(completion.cancel));
    process.stdout.write(`${JSON.stringify({ stage: "profile-setup", slot: config.slot, setupBrowser: "visible",
      next: `Sign in for ChatGPT chat delegation (connect ${PRODUCT_BRAND.remoteMcp} only if delegating file or command tools), then choose Finish setup or close this window.` })}\n`);
  } catch (error) {
    await runtime.stop();
    throw error;
  }
}

void main().catch(error => {
  if (error instanceof ProfileBrowserInUseError) {
    console.error(error.message);
    app.exit(ProfileBrowserInUseError.exitCode);
  } else app.exit(1);
});
