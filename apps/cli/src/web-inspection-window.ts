import { browserInput } from "@tela/electron-host";
import { browserProfileIdentity } from "@tela/browser-host";
import type { BrowserWindow } from "electron";

type InspectionProfile = {
  readonly profileId: string;
  readonly partition?: string | undefined;
  readonly entrypoint: string;
};

/** Only a provider-observed same-origin conversation URL may select a page. */
export function webInspectionUrl(profile: InspectionProfile, observedUrl?: string): string {
  if (observedUrl === undefined) return profile.entrypoint;
  const entrypoint = new URL(profile.entrypoint);
  const observed = new URL(observedUrl);
  if (observed.origin !== entrypoint.origin || !["https:", "http:"].includes(observed.protocol)
    || observed.username || observed.password) throw Error("Inspection session URL does not belong to the selected provider");
  return observed.href;
}

export interface WebInspectionWindow {
  readonly window: BrowserWindow;
  readonly ready: Promise<void>;
  readonly closed: Promise<void>;
  close(): void;
}

/** Human-only Electron surface. No BrowserHost lease, automation or result adoption. */
export function openWebInspectionWindow(input: {
  readonly BrowserWindow: typeof BrowserWindow;
  readonly profile: InspectionProfile;
  readonly url?: string;
  readonly title: string;
}): WebInspectionWindow {
  const partition = input.profile.partition ?? browserProfileIdentity(input.profile.profileId).partition;
  const url = webInspectionUrl(input.profile, input.url);
  const window = new input.BrowserWindow({
    width: 1280, height: 900, minWidth: 800, minHeight: 600, show: true, title: input.title,
    webPreferences: { partition, contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
  });
  const storage = window.webContents.session;
  // Keep the profile reserved until the closed renderer's storage is flushed.
  const closed = new Promise<void>((resolve, reject) => {
    window.once("closed", () => {
      try {
        storage.flushStorageData();
        void storage.cookies.flushStore().then(resolve, reject);
      } catch (error) { reject(error); }
    });
  });
  let closeRequested = false;
  const close = () => {
    if (closeRequested || window.isDestroyed()) return;
    closeRequested = true;
    // An explicit owner close must not hang on a web page's beforeunload.
    window.webContents.once("will-prevent-unload", event => event.preventDefault());
    window.close();
  };
  const ready = browserInput(() => window.loadURL(url), undefined, { profileId: input.profile.profileId }).then(() => {
    if (window.isDestroyed()) throw Error("Inspection window was closed before navigation completed");
  }).catch(async error => {
    close();
    await closed;
    throw error;
  });
  return { window, ready, closed, close };
}
