import { installedPackageVersion, packageOutputPath, prunePackageVersions } from "./retention";
import { PRODUCT_IDENTIFIERS } from "@tela/core";
import { assembleMacApplication } from "../../../packages/product-lifecycle/src/mac-application";
import project from "../../../package.json";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import {
  buildPackagedPayload,
  CURRENT_PACKAGED_LIFECYCLE,
  CURRENT_CHAT_PROCESS_STORE_COMPATIBILITY,
  type PackagedProductManifest,
} from "@tela/product-lifecycle";

const repoRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
type PackagePlatform = "darwin" | "win32" | "linux";
type PackageArch = "arm64" | "x64";

function target(args: readonly string[]): { platform: PackagePlatform; arch: PackageArch } {
  const platform = option(args, "--target-platform") ?? process.platform;
  const arch = option(args, "--target-arch") ?? process.arch;
  if ((platform !== "darwin" && platform !== "win32" && platform !== "linux")
    || (arch !== "arm64" && arch !== "x64")) {
    throw Error(`unsupported package target: ${platform}/${arch}`);
  }
  return { platform, arch };
}

function option(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} requires a value`);
  return value;
}

function requiredOption(args: readonly string[], name: string): string {
  const value = option(args, name);
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function runBun(arguments_: readonly string[]): void {
  execFileSync(process.execPath, [...arguments_], {
    cwd: repoRoot,
    stdio: "inherit",
    env: process.env,
  });
}

function compileExecutable(entrypoint: string, output: string, platform: PackagePlatform, arch: PackageArch): void {
  const bunVersion = project.engines.bun;
  const currentRuntimeMatches = platform === process.platform && arch === process.arch && Bun.version === bunVersion;
  const targetArgs = currentRuntimeMatches
    ? [] : [`--target=bun-${platform === "win32" ? "windows" : platform}-${arch}-v${bunVersion}`];
  runBun(["build", entrypoint, "--compile", ...targetArgs, `--outfile=${output}`]);
}

function electronExecutableRelativePath(platform: PackagePlatform): string {
  if (platform === "darwin") return "Electron.app/Contents/MacOS/Electron";
  return platform === "win32" ? "electron.exe" : "electron";
}

async function electronDistribution(platform: PackagePlatform, arch: PackageArch, temporary: string): Promise<string> {
  const root = resolve(repoRoot, "node_modules", "electron");
  if (platform !== process.platform || arch !== process.arch) {
    // Use Electron's pinned official downloader and extractor without modifying
    // the local host's node_modules/electron/dist or its executable pointer.
    const requireElectron = createRequire(realpathSync(join(root, "install.js")));
    const { downloadArtifact } = requireElectron("@electron/get") as {
      downloadArtifact: (options: { artifactName: "electron"; version: string; platform: PackagePlatform;
        arch: PackageArch; checksums: Record<string, string> }) => Promise<string>;
    };
    const { extract } = requireElectron("@electron-internal/extract-zip") as { extract: (zip: string, options: { dir: string }) => Promise<void> };
    const { version } = requireElectron("./package.json") as { version: string };
    const zip = await downloadArtifact({ artifactName: "electron", version, platform, arch,
      checksums: requireElectron("./checksums.json") });
    const destination = join(temporary, "electron-distribution");
    mkdirSync(destination);
    await extract(zip, { dir: destination });
    return destination;
  }
  const distribution = join(root, "dist");
  if (!existsSync(distribution)) {
    // Bun may install the npm wrapper without running Electron's official
    // download script. Package from this checkout's pinned dependency.
    execFileSync(process.execPath, [join(root, "install.js")], { cwd: repoRoot, stdio: "inherit" });
  }
  if (!existsSync(distribution) || !lstatSync(distribution).isDirectory() || lstatSync(distribution).isSymbolicLink()) {
    throw new Error("Electron distribution is missing after the official electron/install.js postinstall");
  }
  return distribution;
}

function macCodesign(outputPath: string, identity: string, manifest: PackagedProductManifest): void {
  const sign = (path: string, flags: readonly string[] = []) => {
    execFileSync("/usr/bin/codesign", ["--force", ...flags, "--sign", identity, path], {
      stdio: "inherit",
    });
    execFileSync("/usr/bin/codesign", ["--verify", "--strict", "--deep", "--verbose=2", path], {
      stdio: "inherit",
    });
  };
  for (const executable of new Set([manifest.launcher!.executable, ...Object.values(manifest.services).map(service => service.executable)])) {
    sign(join(outputPath, executable));
  }
  const menuBarApp = join(outputPath, "ui", PRODUCT_IDENTIFIERS.appBundle);
  const sparkle = join(menuBarApp, "Contents/Frameworks/Sparkle.framework");
  if (existsSync(sparkle)) {
    // This app does not use Sparkle's sandbox XPC services. Trim them before signing.
    // Follow Sparkle's explicit inside-out signing contract, never --deep re-sign it.
    rmSync(join(sparkle, "Versions/B/XPCServices"), { recursive: true, force: true });
    rmSync(join(sparkle, "XPCServices"), { force: true });
    for (const helper of ["Autoupdate", "Updater.app"]) sign(join(sparkle, "Versions/B", helper), ["--options", "runtime"]);
    sign(sparkle, ["--options", "runtime"]);
  }
  if (existsSync(menuBarApp)) sign(menuBarApp);
  const maintenanceApp = join(outputPath, "ui", "Tela Maintenance.app");
  if (existsSync(maintenanceApp)) sign(maintenanceApp);
  if (manifest.profileRuntime) sign(join(outputPath, "electron", "Electron.app"), ["--deep"]);
}

// Smoke callers use the same layout in their own temporary fixture, rather
// than exposing an alternate output path or pruning the developer's builds.
export async function buildPackage(args: readonly string[], repository: string, installed?: string) {
  // Refuse obsolete or misspelled build options instead of silently ignoring them.
  const valueOptions = new Set(["--version", "--edition", "--target-platform", "--target-arch",
    "--build-number", "--update-feed-url", "--update-public-key", "--mac-codesign-identity"]);
  for (let i = 0; i < args.length; i++) {
    const argument = args[i]!;
    if (argument === "--mac-bundled-agents") continue;
    if (!valueOptions.has(argument)) throw Error(`unknown package build option: ${argument}`);
    if (!args[i + 1] || args[i + 1]!.startsWith("--")) throw Error(`${argument} requires a value`);
    i++;
  }
  const { platform, arch } = target(args);
  const productVersion = requiredOption(args, "--version");
  const edition = option(args, "--edition") ?? "full";
  if (edition !== "full" && edition !== "chat") throw Error("unsupported package edition");
  const chatOnly = edition === "chat";
  const macApp = platform === "darwin" && !chatOnly;
  if (chatOnly && (args.includes("--mac-bundled-agents") || args.includes("--build-number") || args.includes("--update-feed-url") || args.includes("--update-public-key"))) throw Error("Tela Chat is a directory package, not the full macOS application");
  if (platform === "darwin" && (process.platform !== "darwin" || arch !== process.arch)) {
    throw Error("macOS app assembly/signing requires a matching macOS build host");
  }
  const appOptions = macApp ? { buildVersion: requiredOption(args, "--build-number"), feedURL: requiredOption(args, "--update-feed-url"), publicKey: requiredOption(args, "--update-public-key") } : undefined;
  const macCodesignIdentity = platform === "darwin" && process.platform === "darwin" && arch === process.arch ? option(args, "--mac-codesign-identity") ?? "-" : undefined;
  const outputPath = packageOutputPath(repository, { version: productVersion, edition, platform, arch });
  if (lstatSync(outputPath, { throwIfNoEntry: false })) throw Error("package output already exists; choose a new version");
  const temporary = join(dirname(outputPath), ".build-stage");
  rmSync(temporary, { recursive: true, force: true });
  mkdirSync(temporary);
  try {
    const stagedOutput = join(temporary, basename(outputPath));
    const electronBundle = chatOnly ? undefined : await electronDistribution(platform, arch, temporary);
    const executableExtension = platform === "win32" ? ".exe" : "";
    const launcher = join(temporary, `tela${executableExtension}`);
    const profileSetup = join(temporary, "profile-setup.cjs");
    const webRuntime = join(temporary, "web-runtime-main.cjs");
    // The legacy manifest entrypoint now serves Gemini and AI Studio setup.
    const googleWebSetup = join(temporary, "gemini-profile-setup.cjs");
    const menuBar = platform === "darwin" ? join(temporary, "tela-menu-bar") : undefined;

    compileExecutable(chatOnly ? "apps/packaged-launcher/src/entrypoint-chat.ts" : "apps/packaged-launcher/src/entrypoint.ts", launcher, platform, arch);
    if (!chatOnly) {
      runBun(["build", "apps/profile-setup/src/main.ts", "--target=node", "--format=cjs", "--external", "electron",
        `--outfile=${profileSetup}`]);
      runBun(["build", "apps/cli/src/web-runtime-main.ts", "--target=node", "--format=cjs", "--external", "electron",
        `--outfile=${webRuntime}`]);
      runBun(["build", "apps/gemini-profile-setup/src/main.ts", "--target=node", "--format=cjs", "--external", "electron",
        `--outfile=${googleWebSetup}`]);
    }
    if (menuBar) {
      runBun(["run", "apps/menu-bar-macos/build.ts", "--output", menuBar, ...(chatOnly ? ["--chat"] : [])]);
    }

    const notices = join(temporary, "third-party-notices");
    mkdirSync(notices);
    copyFileSync(join(repoRoot, "LICENSE"), join(notices, "ChatGPT-Tela.txt"));
    // Other platforms retain the complete Electron distribution, including its notices.
    for (const name of macApp ? ["LICENSE", "LICENSES.chromium.html"] : []) {
      copyFileSync(join(electronBundle!, name), join(notices, name === "LICENSE" ? "Electron.txt" : name));
    }
    if (macApp) copyFileSync(join(temporary, "Sparkle-LICENSE.txt"), join(notices, "Sparkle.txt"));
    let built = buildPackagedPayload({
      outputPath: stagedOutput,
      noticesSourcePath: notices,
      productVersion,
      chatProcessStore: CURRENT_CHAT_PROCESS_STORE_COMPATIBILITY,
      lifecycle: CURRENT_PACKAGED_LIFECYCLE,
      launcherSourcePath: launcher,
      ...(chatOnly ? { edition: "chat" as const } : {}),
      services: {
        chat: { executableSourcePath: launcher, arguments: ["--tela-daemon", "chat"] },
        gateway: { executableSourcePath: launcher, arguments: ["--tela-daemon", "gateway"] },
      },
      ...(electronBundle ? { profileRuntime: {
        electronBundleSourcePath: electronBundle,
        electronExecutableRelativePath: electronExecutableRelativePath(platform),
        setupEntrypointSourcePath: profileSetup,
        webEntrypointSourcePath: webRuntime,
        geminiSetupEntrypointSourcePath: googleWebSetup,
      } } : {}),
      ...(menuBar ? { menuBarSourcePath: menuBar, menuBarLocalizationSourcePath: join(temporary, "TelaLocalizations.bundle") } : {}),
      ...(macApp ? { menuBarFrameworkSourcePath: join(temporary, "Sparkle.framework"), maintenanceUISourcePath: join(temporary, "tela-maintenance") } : {}),
      ...(macCodesignIdentity
        ? { finalizeStagedPayload: ({ outputPath: staged, manifest }) => macCodesign(staged, macCodesignIdentity, manifest) }
        : {}),
    });

    if (appOptions) built = assembleMacApplication({ payloadPath: stagedOutput, ...appOptions, bundledAgents: args.includes("--mac-bundled-agents"), finalizeBundle(appPath) {
      execFileSync("/usr/bin/codesign", ["--force", "--sign", macCodesignIdentity!, appPath], { stdio: "inherit" });
      execFileSync("/usr/bin/codesign", ["--verify", "--strict", "--deep", appPath], { stdio: "inherit" });
    } });

    renameSync(stagedOutput, outputPath);
    return {
      retiredBuildVersions: prunePackageVersions(repository, productVersion, installed),
      outputPath,
      edition: built.manifest.edition ?? "full",
      productVersion: built.manifest.productVersion,
      payloadFingerprint: built.payloadFingerprint,
      services: built.manifest.services,
      launcher: built.manifest.launcher,
      profileRuntime: built.manifest.profileRuntime,
      menuBar: built.manifest.menuBar,
    };
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const result = await buildPackage(process.argv.slice(2), repoRoot, installedPackageVersion());
  console.log(JSON.stringify(result, null, 2));
}

if (import.meta.main) void main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
