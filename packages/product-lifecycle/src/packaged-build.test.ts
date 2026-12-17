import { packagedPayloadFingerprint } from "./packaged-payload";
import { describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assembleMacApplication } from "./mac-application";
import { buildPackagedPayload } from "./packaged-build";
import { createPackagedInstallBlueprint } from "./packaged-install";
import { packagedInstallSpecFromPayload, readPackagedProductManifest } from "./packaged-manifest";

function fixture(root: string) {
  const input = join(root, "input");
  mkdirSync(join(input, "electron", "bin"), { recursive: true });
  writeFileSync(join(input, "launcher"), "launcher\n", { mode: 0o755 });
  for (const service of ["gateway", "chat"] as const) {
    writeFileSync(join(input, service), `${service}\n`, { mode: 0o755 });
  }
  writeFileSync(join(input, "web-runtime-main.cjs"), "// Web runtime fixture\n");
  writeFileSync(join(input, "gemini-profile-setup.cjs"), "// Gemini setup fixture\n");
  writeFileSync(join(input, "menu-bar"), "menu-bar\n", { mode: 0o755 });
  writeFileSync(join(input, "maintenance"), "maintenance\n", { mode: 0o755 });
  writeFileSync(join(input, "electron", "bin", "electron"), "electron\n", { mode: 0o755 });
  return input;
}

describe("packaged payload builder", () => {
  test("standalone Chat includes the macOS Control Center without a login registration or full-app components", () => {
    const root = mkdtempSync(join(tmpdir(), "tela-chat-gui-package-"));
    try {
      const input = fixture(root), output = join(root, "output");
      const spec = { outputPath: output, productVersion: "1.2.3", edition: "chat" as const,
        launcherSourcePath: join(input, "launcher"), services: {
          gateway: { executableSourcePath: join(input, "launcher") },
          chat: { executableSourcePath: join(input, "launcher") },
        }, menuBarSourcePath: join(input, "menu-bar"),
        menuBarLocalizationSourcePath: resolve("apps/menu-bar-macos/TelaLocalizations.bundle") };
      const built = buildPackagedPayload(spec);
      expect(built.manifest.menuBar?.executable).toBe("ui/Tela.app/Contents/MacOS/tela-menu-bar");
      expect(built.manifest.profileRuntime).toBeUndefined();
      expect(built.manifest.nativeEngine).toBeUndefined();
      expect(built.manifest.macBundledAgents).toBeUndefined();
      expect(Object.keys(built.manifest.services)).toEqual(["gateway", "chat"]);
      for (const path of ["electron", "runtime", "ui/Tela Maintenance.app", "ui/Tela.app/Contents/Frameworks", "ui/Tela.app/Contents/Library/LaunchAgents"]) {
        expect(existsSync(join(output, path))).toBe(false);
      }
      const info = readFileSync(join(output, "ui/Tela.app/Contents/Info.plist"), "utf8");
      expect(info).toContain("<key>CFBundleIdentifier</key><string>io.tela.chat-control-center</string>");
      expect(info).toContain("<key>CFBundleName</key><string>Tela Chat</string>");
      expect(info).toContain("<key>CFBundleDisplayName</key><string>Tela Chat</string>");
      const blueprint = createPackagedInstallBlueprint({ spec: packagedInstallSpecFromPayload(output), platform: "darwin", home: root, environment: {} });
      expect(blueprint.menuBar).toBeUndefined();
      expect(blueprint.services.map(row => row.service)).toEqual(["gateway", "chat"]);
      expect(blueprint.desiredResources.map(row => row.id)).toEqual(["product-binaries", "gateway-service", "chat-service"]);
      expect(() => buildPackagedPayload({ ...spec, outputPath: join(root, "bad"), menuBarFrameworkSourcePath: input })).toThrow("selected edition");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  test("stages a multi-file launcher/services/runtime layout and fingerprints its final tree", () => {
    const root = mkdtempSync(join(tmpdir(), "tela-packaged-build-"));
    const input = fixture(root);
    const output = join(root, "output");


    try {
      const built = buildPackagedPayload({
        outputPath: output,
        productVersion: "1.2.3",
        launcherSourcePath: join(input, "launcher"),
        services: {
          gateway: { executableSourcePath: join(input, "gateway") },
          chat: { executableSourcePath: join(input, "chat") },
        },
        profileRuntime: {
          electronBundleSourcePath: join(input, "electron"),
          electronExecutableRelativePath: "bin/electron",
          webEntrypointSourcePath: join(input, "web-runtime-main.cjs"),
          geminiSetupEntrypointSourcePath: join(input, "gemini-profile-setup.cjs"),
        },
        menuBarSourcePath: join(input, "menu-bar"),
        chatProcessStore: { readVersions: [1, 2], writeVersion: 2 },
        lifecycle: { transitionLaunch: 1, sourceCancellation: 1 },
      });
      expect(built.manifest.workspaceFiles).toBeUndefined();
      expect(built.manifest.lifecycle).toEqual({ transitionLaunch: 1, sourceCancellation: 1 });
      expect(built.manifest.launcher?.executable).toBe("tela");
      expect(built.manifest.services.gateway!.executable).toBe("services/gateway");
      expect(built.manifest.profileRuntime).toEqual({
        executable: "electron/bin/electron",
        webEntrypoint: "runtime/web-runtime-main.cjs",
        geminiSetupEntrypoint: "runtime/gemini-profile-setup.cjs",
      });
      expect(built.manifest.menuBar).toEqual({ executable: "ui/Tela.app/Contents/MacOS/tela-menu-bar" });
      expect(existsSync(join(output, "services", "gateway"))).toBe(true);
      for (const name of ["web-runtime-main.cjs", "gemini-profile-setup.cjs"]) {
        expect(readFileSync(join(output, "runtime", name), "utf8")).toBe(readFileSync(join(input, name), "utf8"));
      }
      expect(existsSync(join(output, "ui", "Tela.app", "Contents", "MacOS", "tela-menu-bar"))).toBe(true);
      const info = readFileSync(join(output, "ui", "Tela.app", "Contents", "Info.plist"), "utf8");
      expect(info).toContain("<key>CFBundlePackageType</key><string>APPL</string>");
      expect(info).toContain("<key>LSMinimumSystemVersion</key><string>13.0</string>");
      expect(info).toContain("<key>LSUIElement</key><true/>");
      expect(info).toContain("<key>CFBundleIdentifier</key><string>io.tela.menu-bar</string>");
      expect(info).toContain("<key>CFBundleName</key><string>Tela</string>");
      expect(info).toContain("<key>CFBundleDisplayName</key><string>Tela</string>");
      expect(packagedPayloadFingerprint(output)).toBe(built.payloadFingerprint);
      const spec = packagedInstallSpecFromPayload(output);
      expect(spec.services).toEqual([
        { service: "gateway", executableRelativePath: "tela", arguments: ["service", "gateway"] },
        { service: "chat", executableRelativePath: "tela", arguments: ["service", "chat"] },
      ]);
      expect(built.manifest.chatProcessStore).toEqual({ readVersions: [1, 2], writeVersion: 2 });
      const manifestPath = join(output, "tela-package-v1.json"), manifestBytes = readFileSync(manifestPath);
      writeFileSync(manifestPath, JSON.stringify({ ...built.manifest, chatProcessStore: { readVersions: [1], writeVersion: 1 } }));
      expect(packagedPayloadFingerprint(output)).not.toBe(built.payloadFingerprint);
      writeFileSync(manifestPath, manifestBytes);
      const { lifecycle, ...withoutLifecycle } = built.manifest;
      writeFileSync(manifestPath, JSON.stringify(withoutLifecycle));
      expect(packagedPayloadFingerprint(output)).not.toBe(built.payloadFingerprint);
      writeFileSync(manifestPath, manifestBytes);
      // Previously issued payloads can still be verified for rollback.
      mkdirSync(join(output, "helpers"));
      writeFileSync(join(output, "helpers", "legacy-helper"), "old payload");
      writeFileSync(manifestPath, JSON.stringify({ ...built.manifest,
        workspaceFiles: { executable: "helpers/legacy-helper", protocolVersion: 2 } }));
      expect(readPackagedProductManifest(output).workspaceFiles?.protocolVersion).toBe(2);
      const oldFingerprint = packagedPayloadFingerprint(output);
      writeFileSync(join(output, "helpers", "legacy-helper"), "tampered");
      expect(packagedPayloadFingerprint(output)).not.toBe(oldFingerprint);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.each([false, true])("assembles one complete macOS app with shared runtime=%s and resolvable manifest paths", shared => {
    const root = mkdtempSync(join(tmpdir(), "tela-mac-app-"));
    try {
      const input = fixture(root), output = join(root, "Tela.app");
      mkdirSync(join(input, "electron/Electron.app/Contents/MacOS"), { recursive: true });
      writeFileSync(join(input, "electron/Electron.app/Contents/MacOS/Electron"), "electron", { mode: 0o755 });
      mkdirSync(join(input, "notices"));
      writeFileSync(join(input, "notices/Electron.txt"), "electron notice");
      writeFileSync(join(input, "notices/Codex-NOTICE.txt"), "codex notice");
      buildPackagedPayload({ outputPath: output, productVersion: "1.2.3", launcherSourcePath: join(input, "launcher"),
        noticesSourcePath: join(input, "notices"),
        services: Object.fromEntries((["gateway", "chat"] as const).map(service => [service, {
          executableSourcePath: join(input, shared ? "launcher" : service),
          arguments: shared ? ["--tela-daemon", service] : [],
        }])) as Record<"gateway" | "chat", { executableSourcePath: string; arguments: string[] }>,
        profileRuntime: { electronBundleSourcePath: join(input, "electron"), electronExecutableRelativePath: "Electron.app/Contents/MacOS/Electron",
          webEntrypointSourcePath: join(input, "web-runtime-main.cjs"), geminiSetupEntrypointSourcePath: join(input, "gemini-profile-setup.cjs") },
        menuBarSourcePath: join(input, "menu-bar"), menuBarLocalizationSourcePath: resolve("apps/menu-bar-macos/TelaLocalizations.bundle"), maintenanceUISourcePath: join(input, "maintenance") });
      const options = { payloadPath: output, buildVersion: "123", feedURL: "https://example.com/updates.xml", publicKey: Buffer.alloc(32).toString("base64"), finalizeBundle: () => {} };
      writeFileSync(join(output, ".tela-owner.json"), "owned");
      expect(() => assembleMacApplication(options)).toThrow("installed payload");
      expect(existsSync(join(output, "services/gateway"))).toBe(!shared);
      rmSync(join(output, ".tela-owner.json"));
      const result = assembleMacApplication({ ...options, bundledAgents: shared, finalizeBundle(app) {
        const spec = packagedInstallSpecFromPayload(app);
        expect(spec.services[0]?.executableRelativePath).toBe("Contents/MacOS/tela");
        const blueprint = createPackagedInstallBlueprint({ spec, platform: "darwin", home: root, environment: {} });
        expect(blueprint.payload.resource.path).toBe(join(root, "Applications", "Tela.app"));
        expect(blueprint.payload.resource.metadataRoot).toBe(join(root, "Library/Application Support/Tela/state/install/application"));
        expect(blueprint.services[0]?.definition).toEqual(expect.objectContaining({ content: expect.stringContaining(join("Contents", "MacOS", "tela")) }));
        if (shared) {
          expect(spec.macBundledAgents).toBe(1);
          for (const entry of [...blueprint.services, blueprint.menuBar!]) {
            expect(entry.resource.identity?.macBundleProgram).toBe("Contents/MacOS/tela");
            const relative = "Contents/Library/LaunchAgents/" + entry.resource.registrationId + ".plist";
            expect(readFileSync(join(app, relative), "utf8")).toContain("<key>BundleProgram</key>");
            expect(entry.resource.identity?.definitionPath).toBe(join(blueprint.paths.binaryRoot, relative));
          }
        } else expect(spec.macBundledAgents).toBeUndefined();
      } });
      expect(readPackagedProductManifest(output)).toEqual(result.manifest);
      expect(result.manifest.profileRuntime).toMatchObject({
        executable: "Contents/Frameworks/Electron.app/Contents/MacOS/Electron",
        webEntrypoint: "Contents/Resources/runtime/web-runtime-main.cjs",
        geminiSetupEntrypoint: "Contents/Resources/runtime/gemini-profile-setup.cjs",
      });
      for (const name of ["web-runtime-main.cjs", "gemini-profile-setup.cjs"]) {
        expect(readFileSync(join(output, "Contents/Resources/runtime", name), "utf8")).toBe(readFileSync(join(input, name), "utf8"));
      }
      expect(existsSync(join(output, "ui"))).toBe(false);
      expect(existsSync(join(output, "electron"))).toBe(false);
      expect(existsSync(join(output, "Contents/Helpers/services"))).toBe(!shared);
      for (const service of ["gateway", "chat"] as const) {
        expect(readFileSync(join(output, result.manifest.services[service]!.executable), "utf8")).toBe(shared ? "launcher\n" : `${service}\n`);
        expect(result.manifest.services[service]!.arguments).toEqual(shared ? ["--tela-daemon", service] : []);
      }
      expect(readFileSync(join(output, "Contents/Info.plist"), "utf8")).toContain("<key>CFBundleVersion</key><string>123</string>");
      const appInfo = readFileSync(join(output, "Contents/Info.plist"), "utf8");
      expect(appInfo).toContain("<key>CFBundleIdentifier</key><string>io.tela.menu-bar</string>");
      expect(appInfo).toContain("<key>CFBundleName</key><string>Tela</string>");
      expect(appInfo).toContain("<key>CFBundleDisplayName</key><string>Tela</string>");
      const maintenanceInfo = readFileSync(join(output, "Contents/Helpers/Tela Maintenance.app/Contents/Info.plist"), "utf8");
      expect(maintenanceInfo).toContain("<key>CFBundleIdentifier</key><string>io.tela.maintenance</string>");
      expect(maintenanceInfo).toContain("<key>CFBundleName</key><string>Tela Maintenance</string>");
      expect(maintenanceInfo).toContain("<key>CFBundleDisplayName</key><string>Tela Maintenance</string>");
      expect(readFileSync(join(output, "Contents/Info.plist"), "utf8")).toContain("<key>LSMinimumSystemVersion</key><string>13.0</string>");
      const translated = readFileSync(join(output, "Contents/Resources/TelaLocalizations.bundle/ko.lproj/Localizable.strings"), "utf8");
      expect(translated).toContain('"Language" = "언어";');
      expect(readFileSync(join(output, "Contents/Helpers/Tela Maintenance.app/Contents/Resources/TelaLocalizations.bundle/ko.lproj/Localizable.strings"), "utf8")).toBe(translated);
      expect(packagedPayloadFingerprint(output)).toBe(result.payloadFingerprint);
      expect(readdirSync(output)).toEqual(["Contents"]);
      expect(readFileSync(join(output, "Contents/Resources/ThirdPartyNotices/Electron.txt"), "utf8")).toBe("electron notice");
      expect(readFileSync(join(output, "Contents/Resources/ThirdPartyNotices/Codex-NOTICE.txt"), "utf8")).toBe("codex notice");
      writeFileSync(join(output, "Contents/Resources/ThirdPartyNotices/Electron.txt"), "changed notice");
      expect(packagedPayloadFingerprint(output)).not.toBe(result.payloadFingerprint);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("the receipt fingerprint changes when payload bytes change", () => {
    const root = mkdtempSync(join(tmpdir(), "tela-packaged-fingerprint-drift-"));
    const input = fixture(root);
    const output = join(root, "output");

    try {
      const built = buildPackagedPayload({
        outputPath: output,
        productVersion: "1.2.3",
        launcherSourcePath: join(input, "launcher"),
        services: {
          gateway: { executableSourcePath: join(input, "gateway") },
          chat: { executableSourcePath: join(input, "chat") },
        },
        profileRuntime: {
          electronBundleSourcePath: join(input, "electron"),
          electronExecutableRelativePath: "bin/electron",
        },
      });
      writeFileSync(join(output, "services", "chat"), "tampered\n");
      expect(packagedPayloadFingerprint(output)).not.toBe(built.payloadFingerprint);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("Windows executable names follow staged sources even when assembled on another OS", () => {
    const root = mkdtempSync(join(tmpdir(), "tela-packaged-windows-names-"));
    try {
      const input = fixture(root);
      writeFileSync(join(input, "launcher.exe"), "windows launcher");
      const built = buildPackagedPayload({ outputPath: join(root, "output"), productVersion: "1.0.0",
        launcherSourcePath: join(input, "launcher.exe"),
        services: Object.fromEntries((["gateway", "chat"] as const).map(service =>
          [service, { executableSourcePath: join(input, "launcher.exe"), arguments: ["--tela-daemon", service] }])) as
          Record<"gateway" | "chat", { executableSourcePath: string; arguments: string[] }>,
        profileRuntime: { electronBundleSourcePath: join(input, "electron"),
          electronExecutableRelativePath: "bin/electron" } });
      expect(built.manifest.launcher?.executable).toBe("tela.exe");
      expect(built.manifest.services.chat.executable).toBe("tela.exe");
      expect(built.manifest.workspaceFiles).toBeUndefined();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("internal Electron symlinks are preserved while cyclic/escaping links are rejected", () => {
    if (process.platform === "win32") return;
    const root = mkdtempSync(join(tmpdir(), "tela-packaged-symlink-"));
    const input = fixture(root);

    try {
      symlinkSync("loop", join(input, "electron", "bin", "loop"));
      expect(() => buildPackagedPayload({
        outputPath: join(root, "bad-cycle"),
        productVersion: "1.2.3",
        launcherSourcePath: join(input, "launcher"),
        services: {
          gateway: { executableSourcePath: join(input, "gateway") },
          chat: { executableSourcePath: join(input, "chat") },
        },
        profileRuntime: {
          electronBundleSourcePath: join(input, "electron"),
          electronExecutableRelativePath: "bin/electron",
        },
      })).toThrow();
      rmSync(join(input, "electron", "bin", "loop"));
      symlinkSync("bin", join(input, "electron", "electron-copy"));
      const output = join(root, "good");
      buildPackagedPayload({
        outputPath: output,
        productVersion: "1.2.3",
        launcherSourcePath: join(input, "launcher"),
        services: {
          gateway: { executableSourcePath: join(input, "gateway") },
          chat: { executableSourcePath: join(input, "chat") },
        },
        profileRuntime: {
          electronBundleSourcePath: join(input, "electron"),
          electronExecutableRelativePath: "bin/electron",
        },
      });
      expect(lstatSync(join(output, "electron", "electron-copy")).isSymbolicLink()).toBe(true);
      rmSync(join(input, "electron", "electron-copy"), { force: true });
      const outside = join(root, "outside");
      mkdirSync(outside);
      writeFileSync(join(outside, "x"), "x");
      symlinkSync(outside, join(input, "electron", "escape"));
      expect(() => buildPackagedPayload({
        outputPath: join(root, "escape-output"),
        productVersion: "1.2.3",
        launcherSourcePath: join(input, "launcher"),
        services: {
          gateway: { executableSourcePath: join(input, "gateway") },
          chat: { executableSourcePath: join(input, "chat") },
        },
        profileRuntime: {
          electronBundleSourcePath: join(input, "electron"),
          electronExecutableRelativePath: "bin/electron",
        },
      })).toThrow("symlink");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
