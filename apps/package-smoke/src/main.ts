import { buildPackage } from "../../package-build/src/main";

import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CURRENT_PACKAGED_LIFECYCLE,
  readPackagedProductManifest,
  packagedPayloadFingerprint,
} from "@tela/product-lifecycle";

const repoRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

function run(command: string, arguments_: readonly string[], cwd = repoRoot): void {
  const result = spawnSync(command, [...arguments_], {
    cwd,
    stdio: "inherit",
    env: process.env,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${arguments_.join(" ")} failed with exit code ${result.status ?? -1}`);
  }
}

function regularFile(path: string, field: string): void {
  if (!existsSync(path)) throw new Error(`${field} is missing: ${path}`);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`${field} is not a regular file: ${path}`);
}

function executableName(name: string): string {
  return process.platform === "win32" ? `${name}.exe` : name;
}

function smokeLauncher(path: string): void {
  const result = spawnSync(path, ["--help"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 5_000,
    maxBuffer: 64 * 1024,
  });
  if (result.error) throw result.error;
  const combined = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (result.status !== 0
    || !combined.includes("tela install")
    || !combined.includes("tela uninstall")
    || !combined.includes("tela cancel-upgrade")
  ) {
    throw new Error(`packaged launcher did not execute its expected CLI boundary (exit=${result.status ?? -1})`);
  }
}

async function main(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "tela-package-smoke-"));

  try {
    const arguments_ = [
      "--version", "0.0.0-ci-smoke",

      ...(process.platform === "darwin" ? ["--mac-codesign-identity", "-", "--build-number", "1",
        "--update-feed-url", "http://127.0.0.1/appcast.xml", "--update-public-key",
        generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64")] : []),
    ];
    const { outputPath: output } = await buildPackage(arguments_, root);

    const manifest = readPackagedProductManifest(output);
    if (!manifest.launcher || !manifest.profileRuntime) {
      throw new Error("package smoke payload is missing launcher/profile runtime metadata");
    }
    if (manifest.lifecycle?.transitionLaunch !== CURRENT_PACKAGED_LIFECYCLE.transitionLaunch
      || manifest.lifecycle?.sourceCancellation !== CURRENT_PACKAGED_LIFECYCLE.sourceCancellation) {
      throw new Error("package smoke payload is missing the current lifecycle protocol");
    }

    const payloadFingerprint = packagedPayloadFingerprint(output);

    const launcherPath = join(output, manifest.launcher.executable);
    regularFile(launcherPath, "packaged launcher");
    for (const service of ["gateway", "chat"] as const) {
      regularFile(join(output, manifest.services[service]!.executable), `packaged ${service} service`);
    }
    if (!manifest.profileRuntime.geminiSetupEntrypoint) throw new Error("package is missing the login setup entrypoint");
    regularFile(join(output, ...manifest.profileRuntime.geminiSetupEntrypoint.split("/")), "packaged login setup entrypoint");
    regularFile(join(output, ...manifest.profileRuntime.executable.split("/")), "packaged Electron executable");
    if (process.platform === "darwin") {
      if (!manifest.menuBar) throw new Error("macOS package smoke payload is missing menu bar metadata");
      regularFile(join(output, manifest.menuBar.executable), "packaged menu bar executable");
      if (!manifest.menuBar.maintenanceExecutable) throw Error("macOS app is missing its independent maintenance UI");
      regularFile(join(output, manifest.menuBar.maintenanceExecutable), "packaged maintenance UI");
      regularFile(join(output, "Contents/Frameworks/Sparkle.framework/Versions/B/Sparkle"), "Sparkle framework");
      if (existsSync(join(output, "Contents/Frameworks/Sparkle.framework/XPCServices"))
        || existsSync(join(output, "Contents/Frameworks/Sparkle.framework/Versions/B/XPCServices"))) {
        throw Error("macOS package retains unused Sparkle sandbox services");
      }
      run("/usr/bin/codesign", ["--verify", "--strict", "--deep", output]);
    } else if (manifest.menuBar) {
      throw new Error("non-macOS package smoke payload unexpectedly contains menu bar metadata");
    }
    smokeLauncher(launcherPath);
    const lifecycleFixture = join(root, executableName("compiled-lifecycle"));
    run(process.execPath, ["build", "--compile", "apps/package-smoke/src/compiled-lifecycle.ts", "--outfile", lifecycleFixture]);
    if (process.platform === "darwin") {
      run("/usr/bin/codesign", ["--force", "--sign", "-", lifecycleFixture]);
      run("/usr/bin/codesign", ["--verify", "--strict", lifecycleFixture]);
    }
    run(lifecycleFixture, []);

    console.log(JSON.stringify({
      platform: process.platform,
      productVersion: manifest.productVersion,
      payloadFingerprint,
      launcher: manifest.launcher.executable,
      services: manifest.services,
      profileRuntime: manifest.profileRuntime,
      menuBar: manifest.menuBar,
      verified: true,
    }, null, 2));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

void main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
