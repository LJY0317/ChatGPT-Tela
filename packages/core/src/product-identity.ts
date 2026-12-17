const productName = "Tela";
const cli = "tela";
const bundleIdPrefix = "io.tela";
const appBundle = "Tela.app";
const menuBarExecutable = `${cli}-menu-bar`;
const menuBarPath = `Contents/MacOS/${menuBarExecutable}`;

export const PRODUCT_BRAND = {
  name: productName,
  chat: `${productName} Chat`,
  gateway: `${productName} Gateway`,
  maintenance: `${productName} Maintenance`,
  localMcp: `${productName} Local`,
  remoteMcp: `${productName} Remote`,
} as const;

// Canonical installed identities. Persistent identities deliberately do not
// derive from the display brand.
export const PRODUCT_IDENTIFIERS = {
  cli,
  appBundle,
  bundleIdPrefix,
  macLaunchAgentPrefix: `${bundleIdPrefix}.`,
  macMenuBarBundleId: `${bundleIdPrefix}.menu-bar`,
  macChatControlCenterBundleId: `${bundleIdPrefix}.chat-control-center`,
  macMaintenanceBundleId: `${bundleIdPrefix}.maintenance`,
  macLauncherPath: `Contents/MacOS/${cli}`,
  macMenuBarExecutable: menuBarExecutable,
  macMenuBarPath: menuBarPath,
  macControlCenterExecutable: `ui/${appBundle}/${menuBarPath}`,
  macMaintenanceAppBundle: "Tela Maintenance.app",
  macMaintenanceExecutable: `${cli}-maintenance`,
  linuxServicePrefix: `${cli}-`,
  windowsServicePrefix: "Tela",
  packageProduct: cli,
  packageManifest: `${cli}-package-v1.json`,
  ownershipManifest: "ownership-v1.json",
  ownershipMarker: `.${cli}-owner.json`,
  payloadReceipt: `.${cli}-payload-v1.json`,
  payloadSignature: `${cli}-package-signature-v1.json`,
  credentialService: bundleIdPrefix,
  diagnosticOwner: `${cli}-diagnostics-v1`,
  dataDirectory: "Tela",
  xdgDirectory: "tela",
  envPrefix: "TELA_",
  localMcp: "tela-local",
  remoteMcp: "tela-remote",
  tailscalePath: "/tela",
} as const;

/** Read the current product environment namespace only. */
export function readTelaEnv(env: Readonly<Record<string, string | undefined>>, suffix: string): string | undefined {
  return env[PRODUCT_IDENTIFIERS.envPrefix + suffix];
}

/** Keep custom operator paths; normalize trailing slashes on the product-owned endpoint. */
export function canonicalRemoteMcpUrl(url: URL): URL {
  const canonical = new URL(url.href);
  const path = canonical.pathname.replace(/\/+$/, "");
  if (path === PRODUCT_IDENTIFIERS.tailscalePath) {
    canonical.pathname = PRODUCT_IDENTIFIERS.tailscalePath;
  }
  return canonical;
}
