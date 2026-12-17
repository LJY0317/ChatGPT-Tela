import { buildPackage } from "./main";
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

test("package build rejects the retired file publisher option without assembling a payload", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-package-retired-option-"));
  try {
    await expect(buildPackage(["--version", "0.0.0-test", "--workspace-files", join(root, "helper")], root))
      .rejects.toThrow("unknown package build option: --workspace-files");
    expect(existsSync(join(root, "build"))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the standalone Chat compilation root excludes Work execution modules", () => {
  const root = mkdtempSync(join(tmpdir(), "tela-chat-build-graph-"));
  try {
    const entry = fileURLToPath(new URL("../../packaged-launcher/src/entrypoint-chat.ts", import.meta.url));
    const metadata = join(root, "graph.json");
    const built = Bun.spawnSync([process.execPath, "build", entry, "--target=bun",
      "--outdir=" + join(root, "bundle"), "--metafile=" + metadata], { stdout: "pipe", stderr: "pipe" });
    expect(built.exitCode, built.stderr.toString()).toBe(0);
    const modules = Object.keys(JSON.parse(readFileSync(metadata, "utf8")).inputs)
      .map(path => path.replaceAll("\\", "/"));
    const contains = (path: string) => modules.some(module => module === path || module.endsWith("/" + path));
    for (const module of ["apps/chat-daemon/src/main.ts", "apps/gateway-daemon/src/main.ts",
      "apps/local-mcp/src/main.ts", "apps/packaged-launcher/src/shared-cli.ts", "apps/packaged-launcher/src/local-mcp-command.ts"])
      expect(contains(module)).toBe(true);
    for (const module of ["apps/packaged-launcher/src/main.ts", "apps/packaged-launcher/src/entrypoint.ts",
      "apps/packaged-launcher/src/application-update.ts",
      "apps/packaged-launcher/src/update-work.ts", "apps/packaged-launcher/src/work-bootstrap.ts",
      "apps/packaged-launcher/src/work-maintenance.ts", "apps/cli/src/profile-ownership.ts",
      "packages/default-desktop-target/src/doctor.ts",
      "apps/cli/src/delegation-command.ts", "apps/cli/src/web-command.ts", "apps/cli/src/web-runtime.ts",
      "apps/packaged-launcher/src/web.ts"]) expect(contains(module)).toBe(false);
    for (const directory of ["apps/profile-setup/",
      "packages/chatgpt/", "packages/browser-host/", "packages/electron-host/",
      "packages/setup/", "packages/chatgpt-profile/", "packages/web-delegation-core/",
      "packages/provider-gemini-web/", "packages/provider-ai-studio-web/", "packages/provider-claude-web/", "apps/gemini-profile-setup/"]) {
      expect(modules.some(module => module.startsWith(directory) || module.includes("/" + directory))).toBe(false);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
