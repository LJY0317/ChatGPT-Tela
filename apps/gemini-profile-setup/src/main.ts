import { app, BrowserWindow, dialog, Menu } from "electron";
import { configureProductBrowserStorage } from "@tela/electron-host";
import { ProfileBrowserInUseError } from "@tela/core";
import { GeminiWebProfileManager } from "@tela/provider-gemini-web";
import { ensureAiStudioUserDataDirectory, inspectAiStudioLogin, resolveAiStudioWebProfile } from "@tela/provider-ai-studio-web";
import { ensureClaudeUserDataDirectory, inspectClaudeLogin, resolveClaudeWebProfile } from "@tela/provider-claude-web";
import {
  createGeminiSetupCompletion,
  createGeminiSetupWindowCloseHandler,
  parseGeminiProfileSetupArguments,
} from "./setup";
import { openWebInspectionWindow } from "../../cli/src/web-inspection-window";

async function main(): Promise<void> {
  const options = parseGeminiProfileSetupArguments(process.argv.slice(2));
  const profiles = new GeminiWebProfileManager();
  const gemini = options.provider === "gemini" ? profiles.resolve(options.slot) : undefined;
  const claude = options.provider === "claude" ? resolveClaudeWebProfile({ slot: options.slot }) : undefined;
  const profile = gemini ?? claude ?? resolveAiStudioWebProfile({ slot: options.slot });
  if (gemini) profiles.ensureUserDataDirectory(gemini);
  else if (claude) ensureClaudeUserDataDirectory(claude);
  else ensureAiStudioUserDataDirectory(profile);
  const name = gemini ? "Gemini" : claude ? "Claude" : "AI Studio";
  const next = gemini
    ? "Sign in, check Tela Remote in both Chat and Task, then choose Finish setup from the app menu."
    : claude ? "Sign in to Claude, configure Tela Remote if needed, then choose Finish setup from the app menu."
      : "Sign in to Google in the AI Studio Playground, then choose Finish setup from the app menu.";
  try { configureProductBrowserStorage(app, profile.userDataDir); }
  catch (error) {
    if (!(error instanceof ProfileBrowserInUseError)) throw error;
    console.error(`${profile.profileId} is already open`);
    app.exit(2);
    return;
  }

  await app.whenReady();
  const inspection = openWebInspectionWindow({ BrowserWindow, profile,
    title: `Tela ${name} Profile ${profile.slot} Setup` });
  const { window } = inspection;
  // Setup has its own completion/exit lifecycle; observe a storage-flush failure.
  void inspection.closed.catch(error => console.error(error));
  await inspection.ready;

  let exiting = false;
  const completion = createGeminiSetupCompletion({
    inspectLogin: async () => gemini ? profiles.inspectLogin(window.webContents.session)
      : new URL(window.webContents.getURL()).origin === new URL(profile.entrypoint).origin
        ? claude ? inspectClaudeLogin(window.webContents.session) : inspectAiStudioLogin(window.webContents.session)
        : "signed_out",
    saveSetup: () => { if (gemini) profiles.saveSetup(gemini, { loginStatus: "signed_in", connectorConfirmed: true }); },
    close: async () => { if (!window.isDestroyed()) window.destroy(); },
    exit: code => {
      exiting = true;
      process.stdout.write(`${JSON.stringify({ stage: options.provider + "-profile-setup-complete", provider: options.provider,
        slot: profile.slot, profileId: profile.profileId, readiness: code === 0 ? "verified" : "cancelled",
        ...(code === 0 && gemini ? { connectorStatus: "user_confirmed", statePath: gemini.statePath } : {}) })}\n`);
      if (code === 0) app.quit();
      else app.exit(code);
    },
    needsLogin: async status => {
      await dialog.showMessageBox(window, {
        type: "info",
        title: name + " setup",
        message: status === "signed_out" ? name + " login was not detected" : name + " login status could not be checked",
        detail: next,
        buttons: ["Continue setup"],
      });
    },
  });
  const perform = (action: () => Promise<void>) => {
    void action().catch(error => {
      exiting = true;
      console.error(error);
      app.exit(1);
    });
  };

  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: "Tela " + name + " Setup", submenu: [
      { label: "Finish setup", accelerator: "CmdOrCtrl+Return", click: () => perform(completion.finish) },
      { label: "Cancel setup", click: () => perform(completion.cancel) },
      { type: "separator" },
      { role: "quit" },
    ] },
    { role: "editMenu" },
  ]));
  window.on("close", createGeminiSetupWindowCloseHandler({
    isExiting: () => exiting,
    finish: completion.finish,
    perform,
  }));
  app.on("before-quit", event => {
    if (!exiting) {
      event.preventDefault();
      perform(completion.cancel);
    }
  });
  process.once("SIGINT", () => perform(completion.finish));
  process.once("SIGTERM", () => perform(completion.cancel));

  process.stdout.write(`${JSON.stringify({ stage: options.provider + "-profile-setup", provider: options.provider,
    slot: profile.slot, profileId: profile.profileId, userDataDir: profile.userDataDir,
    partition: profile.partition, entrypoint: profile.entrypoint,
    next })}\n`);
}

void main().catch(error => {
  console.error(error);
  app.exit(1);
});
