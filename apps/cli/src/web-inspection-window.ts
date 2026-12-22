import { browserInput } from "@tela/electron-host";
import { browserProfileIdentity } from "@tela/browser-host";
import type { BrowserWindow, WebContentsView } from "electron";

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
  readonly lastUrl?: () => string | undefined;
  close(): void;
}

export interface WebInspectionOpenOptions {
  readonly title?: string;
  readonly notice?: string;
  readonly onUrlChange?: (url: string) => void;
}

const NOTICE_BANNER_HEIGHT = 56;

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;")
    .replaceAll("'", "&#39;");
}

function buildNoticeChromeDataUrl(noticeText: string): string {
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#111827;color:#f9fafb;font:600 13px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;}main{box-sizing:border-box;height:${NOTICE_BANNER_HEIGHT}px;padding:8px 16px;display:flex;align-items:center;justify-content:center;text-align:center;border-bottom:1px solid rgba(255,255,255,0.12);}</style></head><body><main>${escapeHtml(noticeText)}</main></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

/** Human-only Electron surface. No BrowserHost lease, automation or result adoption. */
export function openWebInspectionWindow(input: {
  readonly BrowserWindow: typeof BrowserWindow;
  readonly WebContentsView?: typeof WebContentsView;
  readonly profile: InspectionProfile;
  readonly url?: string;
  readonly title: string;
  readonly notice?: string;
  readonly onUrlChange?: (url: string) => void;
}): WebInspectionWindow {
  const partition = input.profile.partition ?? browserProfileIdentity(input.profile.profileId).partition;
  const url = webInspectionUrl(input.profile, input.url);
  const useOuterBannerView = Boolean(input.notice && input.WebContentsView);
  const window = new input.BrowserWindow({
    width: 1280, height: 900, minWidth: 800, minHeight: 600, show: true, title: input.title,
    ...(useOuterBannerView ? { backgroundColor: "#111827" } : {}),
    webPreferences: {
      ...(useOuterBannerView ? {} : { partition }),
      contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false,
    },
  });
  // When a notice banner is requested, host the provider page inside a separate
  // WebContentsView below the window's own chrome so the provider page DOM is never touched.
  let pageView: WebContentsView | undefined;
  if (useOuterBannerView) {
    const ViewCtor = input.WebContentsView!;
    pageView = new ViewCtor({
      webPreferences: { partition, contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
    });
    window.contentView.addChildView(pageView);
    const layoutPageView = () => {
      if (window.isDestroyed() || !pageView) return;
      const bounds = window.getContentBounds();
      const top = Math.min(NOTICE_BANNER_HEIGHT, bounds.height);
      pageView.setBounds({ x: 0, y: top, width: bounds.width, height: Math.max(0, bounds.height - top) });
    };
    layoutPageView();
    window.on("resize", layoutPageView);
    void window.loadURL(buildNoticeChromeDataUrl(input.notice!)).catch(() => {});
  }
  const pageWebContents = pageView ? pageView.webContents : window.webContents;
  const storage = pageWebContents.session;
  let observedUrl: string | undefined = url;
  const handleUrl = (navUrl: string) => {
    observedUrl = navUrl;
    try { input.onUrlChange?.(navUrl); } catch { /* Observer failure cannot disrupt Electron navigation. */ }
  };
  pageWebContents.on("did-navigate", (_event, navUrl) => handleUrl(navUrl));
  pageWebContents.on("did-navigate-in-page", (_event, navUrl) => handleUrl(navUrl));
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
    pageWebContents.once("will-prevent-unload", event => event.preventDefault());
    window.close();
  };
  const ready = browserInput(() => pageWebContents.loadURL(url), undefined, { profileId: input.profile.profileId }).then(() => {
    if (window.isDestroyed()) throw Error("Inspection window was closed before navigation completed");
  }).catch(async error => {
    close();
    await closed;
    throw error;
  });
  return { window, ready, closed, close, lastUrl: () => observedUrl };
}
