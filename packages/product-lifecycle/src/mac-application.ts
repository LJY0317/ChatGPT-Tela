import { mkdirSync, renameSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { PRODUCT_IDENTIFIERS, PRODUCT_BRAND } from "@tela/core";
import { dirname, join, resolve } from "node:path";
import { MAC_LAUNCHER, macAgentPath, renderMacBundleAgent } from "./mac-background-registration";
import { packagedPayloadFingerprint } from "./packaged-payload";
import { PACKAGED_PRODUCT_MANIFEST, parsePackagedProductManifest, readPackagedProductManifest } from "./packaged-manifest";

/** Convert a newly built, disposable flat payload in place. Never accepts an installed tree. */
export function assembleMacApplication(input: {
  payloadPath: string;
  buildVersion: string;
  feedURL: string;
  publicKey: string;
  finalizeBundle: (appPath: string) => void;
  bundledAgents?: boolean;
}) {
  if (!/^\d+(\.\d+){0,2}$/.test(input.buildVersion)) throw Error("macOS build version must be numeric");
  const feed = new URL(input.feedURL);
  if (feed.protocol !== "https:" && !(feed.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(feed.hostname))) {
    throw Error("update feed must use HTTPS or loopback HTTP");
  }
  if (!/^[A-Za-z0-9+/]{43}=$/.test(input.publicKey) || Buffer.from(input.publicKey, "base64").length !== 32) throw Error("update public key must be Ed25519");
  const root = resolve(input.payloadPath);
  if (existsSync(join(root, PRODUCT_IDENTIFIERS.ownershipMarker)) || existsSync(join(root, PRODUCT_IDENTIFIERS.payloadReceipt))) {
    throw Error("cannot assemble an installed payload");
  }
  const previous = readPackagedProductManifest(root);
  if (previous.product !== PRODUCT_IDENTIFIERS.packageProduct) throw Error("Use a canonical Tela package for app assembly.");
  if (!previous.menuBar || !previous.launcher || !previous.profileRuntime?.executable.startsWith("electron/Electron.app/")) {
    throw Error("macOS application requires a launcher, menu and Electron.app runtime");
  }
  const contents = join(root, "Contents");
  if (existsSync(contents)) throw Error("application assembly already started");
  const move = (from: string, to: string) => {
    mkdirSync(dirname(join(root, to)), { recursive: true });
    renameSync(join(root, from), join(root, to));
  };
  move(previous.launcher.executable, PRODUCT_IDENTIFIERS.macLauncherPath);
  move(previous.menuBar.executable, PRODUCT_IDENTIFIERS.macMenuBarPath);
  if (existsSync(join(root, "services"))) move("services", "Contents/Helpers/services");
  move("electron/Electron.app", "Contents/Frameworks/Electron.app");
  if (existsSync(join(root, `ui/${PRODUCT_IDENTIFIERS.appBundle}/Contents/Frameworks/Sparkle.framework`))) {
    move(`ui/${PRODUCT_IDENTIFIERS.appBundle}/Contents/Frameworks/Sparkle.framework`, "Contents/Frameworks/Sparkle.framework");
  }
  if (existsSync(join(root, `ui/${PRODUCT_IDENTIFIERS.appBundle}/Contents/Resources/TelaLocalizations.bundle`))) {
    move(`ui/${PRODUCT_IDENTIFIERS.appBundle}/Contents/Resources/TelaLocalizations.bundle`, "Contents/Resources/TelaLocalizations.bundle");
  }
  if (existsSync(join(root, "runtime"))) move("runtime", "Contents/Resources/runtime");
  if (existsSync(join(root, "third-party-notices"))) {
    move("third-party-notices", "Contents/Resources/ThirdPartyNotices");
  }
  if (previous.menuBar.maintenanceExecutable) move(`ui/${PRODUCT_IDENTIFIERS.macMaintenanceAppBundle}`, `Contents/Helpers/${PRODUCT_IDENTIFIERS.macMaintenanceAppBundle}`);
  if (previous.workspaceFiles) move("helpers", "Contents/Helpers/helpers");
  // The product executable is now part of this app; remove its duplicate menu bundle.
  rmSync(join(root, "ui"), { recursive: true });
  rmSync(join(root, "electron"), { recursive: true });
  const manifest = parsePackagedProductManifest({
    ...previous,
    ...(input.bundledAgents ? { macBundledAgents: 1 } : {}),
    launcher: { executable: PRODUCT_IDENTIFIERS.macLauncherPath },
    menuBar: { executable: PRODUCT_IDENTIFIERS.macMenuBarPath,
      ...(previous.menuBar.maintenanceExecutable ? { maintenanceExecutable: `Contents/Helpers/${PRODUCT_IDENTIFIERS.macMaintenanceAppBundle}/Contents/MacOS/${PRODUCT_IDENTIFIERS.macMaintenanceExecutable}` } : {}) },
    services: Object.fromEntries(Object.entries(previous.services).map(([id, service]) => [id, { ...service,
      executable: service.executable === previous.launcher!.executable ? PRODUCT_IDENTIFIERS.macLauncherPath : `Contents/Helpers/${service.executable}` }])),
    profileRuntime: {
      executable: previous.profileRuntime.executable.replace("electron/", "Contents/Frameworks/"),
      ...(previous.profileRuntime.entrypoint ? { entrypoint: `Contents/Resources/${previous.profileRuntime.entrypoint}` } : {}),
      ...(previous.profileRuntime.setupEntrypoint ? { setupEntrypoint: `Contents/Resources/${previous.profileRuntime.setupEntrypoint}` } : {}),
      ...(previous.profileRuntime.webEntrypoint ? { webEntrypoint: `Contents/Resources/${previous.profileRuntime.webEntrypoint}` } : {}),
      ...(previous.profileRuntime.geminiSetupEntrypoint ? { geminiSetupEntrypoint: `Contents/Resources/${previous.profileRuntime.geminiSetupEntrypoint}` } : {}),
    },
    ...(previous.workspaceFiles ? { workspaceFiles: { ...previous.workspaceFiles, executable: `Contents/Helpers/${previous.workspaceFiles.executable}` } } : {}),
  });
  writeFileSync(join(contents, "Resources", PACKAGED_PRODUCT_MANIFEST), JSON.stringify(manifest, null, 2) + "\n");
  rmSync(join(root, PACKAGED_PRODUCT_MANIFEST));
  const xml = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
  const strings = {
    CFBundleExecutable: PRODUCT_IDENTIFIERS.macMenuBarExecutable, CFBundleIdentifier: PRODUCT_IDENTIFIERS.macMenuBarBundleId,
    CFBundleName: PRODUCT_BRAND.name, CFBundleDisplayName: PRODUCT_BRAND.name, CFBundlePackageType: "APPL", CFBundleVersion: input.buildVersion,
    CFBundleShortVersionString: manifest.productVersion, LSMinimumSystemVersion: "13.0", SUFeedURL: input.feedURL, SUPublicEDKey: input.publicKey,
  };
  writeFileSync(join(contents, "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>${Object.entries(strings).map(([key, value]) => `<key>${key}</key><string>${xml(value)}</string>`).join("")}<key>LSUIElement</key><true/><key>SUEnableAutomaticChecks</key><true/><key>SUAllowsAutomaticUpdates</key><false/><key>SUVerifyUpdateBeforeExtraction</key><true/></dict></plist>\n`);
  if (input.bundledAgents) {
    for (const kind of [...Object.keys(manifest.services).sort(), "menu-bar"]) {
      const label = PRODUCT_IDENTIFIERS.macLaunchAgentPrefix + kind;
      const path = macAgentPath(root, label);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, renderMacBundleAgent(label, MAC_LAUNCHER,
        kind === "menu-bar" ? ["--tela-open-at-login"] : ["service", kind], kind === "menu-bar"));
    }
  }
  input.finalizeBundle(root);
  // No mutable owner marker or installed receipt is written into the signed app.
  return { outputPath: root, manifest, payloadFingerprint: packagedPayloadFingerprint(root) };
}
