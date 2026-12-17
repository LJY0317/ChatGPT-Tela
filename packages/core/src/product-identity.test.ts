import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { PRODUCT_BRAND, PRODUCT_IDENTIFIERS, canonicalRemoteMcpUrl, readTelaEnv } from "./product-identity";

test("production sources do not reintroduce the retired product display name", () => {
  const root = resolve(import.meta.dir, "../../..");
  const definitions = new Set(["packages/default-desktop-target/src/provider-configuration.ts", "apps/menu-bar-macos/localization.swift"]);
  const violations: string[] = [];
  function scan(directory: string) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith(".") && !["node_modules", "build", "dist", "fixtures"].includes(entry.name)) scan(path);
        continue;
      }
      if (!entry.isFile() || !/\.(ts|swift)$/.test(entry.name) || /(?:\.test\.ts|\.spec\.ts|-tests?\.swift|-test-stub\.swift|\.d\.ts)$/.test(entry.name)) continue;
      const name = relative(root, path);
      if (definitions.has(name)) continue;
      readFileSync(path, "utf8").split("\n").forEach((line, index) => {
        if (line.includes("ChatGPT Tela") && !/^\s*(?:\/\/|\/\*|\*)/.test(line)) {
          violations.push(`${name}:${index + 1}`);
        }
      });
    }
  }
  for (const directory of ["apps", "packages"]) scan(join(root, directory));
  expect(violations).toEqual([]);
});

test("centralized product branding and Phase 2 targets retain their canonical values", () => {
  expect(PRODUCT_BRAND).toEqual({
    name: "Tela",
    chat: "Tela Chat",
    gateway: "Tela Gateway",
    maintenance: "Tela Maintenance",
    localMcp: "Tela Local",
    remoteMcp: "Tela Remote",
  });
  expect(PRODUCT_IDENTIFIERS).toEqual({
    cli: "tela",
    appBundle: "Tela.app",
    bundleIdPrefix: "io.tela",
    macLaunchAgentPrefix: "io.tela.",
    macMenuBarBundleId: "io.tela.menu-bar",
    macChatControlCenterBundleId: "io.tela.chat-control-center",
    macMaintenanceBundleId: "io.tela.maintenance",
    macLauncherPath: "Contents/MacOS/tela",
    macMenuBarExecutable: "tela-menu-bar",
    macMenuBarPath: "Contents/MacOS/tela-menu-bar",
    macControlCenterExecutable: "ui/Tela.app/Contents/MacOS/tela-menu-bar",
    macMaintenanceAppBundle: "Tela Maintenance.app",
    macMaintenanceExecutable: "tela-maintenance",
    linuxServicePrefix: "tela-",
    windowsServicePrefix: "Tela",
    packageProduct: "tela",
    packageManifest: "tela-package-v1.json",
    ownershipManifest: "ownership-v1.json",
    ownershipMarker: ".tela-owner.json",
    payloadReceipt: ".tela-payload-v1.json",
    payloadSignature: "tela-package-signature-v1.json",
    credentialService: "io.tela",
    diagnosticOwner: "tela-diagnostics-v1",
    dataDirectory: "Tela",
    xdgDirectory: "tela",
    envPrefix: "TELA_",
    localMcp: "tela-local",
    remoteMcp: "tela-remote",
    tailscalePath: "/tela",
  });
});

test("Tela environment accepts only current keys, including explicit empty values", () => {
  expect(readTelaEnv({ TELA_TEST: "new", CHATGPT_TELA_TEST: "old" }, "TEST")).toBe("new");
  expect(readTelaEnv({ TELA_TEST: "", CHATGPT_TELA_TEST: "old" }, "TEST")).toBe("");
  expect(readTelaEnv({ CHATGPT_TELA_TEST: "old" }, "TEST")).toBeUndefined();
  expect(readTelaEnv({}, "TEST")).toBeUndefined();
});

test("canonical remote MCP URL normalizes only the product-owned path", () => {
  expect(canonicalRemoteMcpUrl(new URL("https://example.invalid/tela/?tela-tools=direct")).href)
    .toBe("https://example.invalid/tela?tela-tools=direct");
  expect(canonicalRemoteMcpUrl(new URL("https://example.invalid/custom")).pathname).toBe("/custom");
});
