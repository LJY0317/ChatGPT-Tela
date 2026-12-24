import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerTemporaryFixtureCleanup } from "../../../tests/support/temporary-fixtures";
import { commandInvocation } from "./command-environment";

const removeFixture = registerTemporaryFixtureCleanup();

test("minimal macOS daemon PATH includes standard user and project toolchains", () => {
  const result = commandInvocation("bun --version", {
    platform: "darwin", home: "/home/fixture", cwd: "/project/sub", workspaceRoot: "/project",
    environment: { PATH: "/usr/bin:/bin:/usr/bin:.:", OPENAI_API_KEY: "fixture", ENV: "/startup",
      TELA_INSTALL_ID: "fixture", LANG: "en_US.UTF-8", CARGO_HOME: "/custom/cargo" },
  });
  expect(result.args).toEqual(["-c", "bun --version"]);
  expect(result.env.PATH!.split(":")).toEqual([
    "/project/sub/node_modules/.bin", "/project/node_modules/.bin",
    "/home/fixture/.bun/bin", "/custom/cargo/bin", "/home/fixture/.volta/bin",
    "/home/fixture/.local/bin", "/home/fixture/bin", "/opt/homebrew/bin", "/opt/homebrew/sbin",
    "/opt/local/bin", "/opt/local/sbin", "/usr/local/bin", "/usr/local/sbin",
    "/usr/bin", "/bin", "/usr/sbin", "/sbin",
  ]);
  expect(result.env).toMatchObject({ HOME: "/home/fixture", LANG: "en_US.UTF-8", CARGO_HOME: "/custom/cargo" });
  for (const key of ["OPENAI_API_KEY", "ENV", "TELA_INSTALL_ID"]) expect(result.env[key]).toBeUndefined();
});

test("Windows uses case-insensitive environment keys and native path joining", () => {
  const result = commandInvocation("echo first\necho second", {
    platform: "win32", home: "C:\\Users\\fixture", cwd: "D:\\project", workspaceRoot: "D:\\project",
    environment: { Path: 'C:\\Windows\\System32;c:\\WINDOWS\\SYSTEM32;relative;"C:\\Program Files\\nodejs"',
      ComSpec: "C:\\Windows\\System32\\cmd.exe", SystemRoot: "C:\\Windows",
      AppData: "C:\\Users\\fixture\\AppData\\Roaming", API_TOKEN: "fixture" },
  });
  expect(result.executable).toBe("C:\\Windows\\System32\\cmd.exe");
  expect(result.args).toEqual(["/d", "/s", "/c", "echo first& echo second"]);
  expect(result.env.PATH!.split(";")).toEqual([
    "D:\\project\\node_modules\\.bin", "C:\\Windows\\System32", "C:\\Program Files\\nodejs",
    "C:\\Users\\fixture\\.bun\\bin", "C:\\Users\\fixture\\.cargo\\bin", "C:\\Users\\fixture\\.volta\\bin",
    "C:\\Users\\fixture\\.local\\bin", "C:\\Users\\fixture\\bin",
    "C:\\Users\\fixture\\AppData\\Roaming\\npm", "C:\\Windows",
  ]);
  expect(result.env.API_TOKEN).toBeUndefined();
});

test("Linux standard paths include Linuxbrew and respect inherited runtime selection", () => {
  const result = commandInvocation("node", {
    platform: "linux", home: "/home/fixture", cwd: "/project", workspaceRoot: "/project",
    environment: { PATH: "/custom/node/bin:/usr/bin", BUN_INSTALL: "/custom/bun", PNPM_HOME: "/custom/pnpm" },
  });
  const paths = result.env.PATH!.split(":");
  expect(paths.slice(0, 4)).toEqual(["/project/node_modules/.bin", "/custom/node/bin", "/custom/bun/bin", "/home/fixture/.cargo/bin"]);
  expect(paths.slice(-4)).toEqual(["/usr/bin", "/bin", "/usr/sbin", "/sbin"]);
  for (const entry of ["/custom/pnpm", "/home/fixture/.linuxbrew/bin", "/home/linuxbrew/.linuxbrew/bin", "/bin"]) {
    expect(paths).toContain(entry);
  }
  expect(paths).not.toContain("/opt/homebrew/bin");
});

test("real commands find fixture tools without shell startup or unrelated variables", () => {
  if (process.platform === "win32") return;
  const root = mkdtempSync(join(tmpdir(), "tela-command-environment-"));
  try {
    const home = join(root, "home"), project = join(root, "project");
    for (const [dir, tool] of [
      [join(home, ".bun", "bin"), "fixture-bun"],
      [join(home, ".cargo", "bin"), "fixture-cargo"],
      [join(project, "node_modules", ".bin"), "fixture-local"],
    ] as const) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, tool), "#!/bin/sh\nprintf '%s\\n' \""+"$0\"\n", { mode: 0o700 });
    }
    const profile = join(home, ".profile");
    writeFileSync(profile, "printf startup-ran\\n; export UNRELATED=bad\n");
    const command = "fixture-bun && fixture-cargo && fixture-local && test -z \"$UNRELATED\" && test -z \"$API_TOKEN\"";
    for (let i = 0; i < 2; i++) {
      const invocation = commandInvocation(command, { cwd: project, workspaceRoot: project, home,
        environment: { HOME: home, PATH: "/usr/bin:/bin", ENV: profile, BASH_ENV: profile, API_TOKEN: "fixture", UNRELATED: "fixture" } });
      const result = spawnSync(invocation.executable, invocation.args, { cwd: project, env: invocation.env, encoding: "utf8" });
      expect(result.status).toBe(0);
      expect(result.stdout.trim().split("\n").map(line => line.split("/").at(-1))).toEqual(["fixture-bun", "fixture-cargo", "fixture-local"]);
    }
    const missing = commandInvocation("tela-fixture-nonexistent-tool", { cwd: project, workspaceRoot: project, home,
      environment: { PATH: "/usr/bin:/bin" } });
    const result = spawnSync(missing.executable, missing.args, { cwd: project, env: missing.env, encoding: "utf8" });
    expect(result.status).toBe(127);
    expect(result.stderr).toContain("tela-fixture-nonexistent-tool");
  } finally { removeFixture(root); }
});

test("installed Tela executable appends its own CLI directory at the end of PATH, while dev bun does not", () => {
  const macInstalled = commandInvocation("tela --version", {
    platform: "darwin", home: "/home/fixture", cwd: "/project", workspaceRoot: "/project",
    environment: { PATH: "/usr/bin:/bin" },
    execPath: "/Applications/Tela.app/Contents/MacOS/tela",
  });
  const macPaths = macInstalled.env.PATH!.split(":");
  expect(macPaths.at(-1)).toBe("/Applications/Tela.app/Contents/MacOS");
  expect(macPaths.indexOf("/usr/bin")).toBeLessThan(macPaths.indexOf("/Applications/Tela.app/Contents/MacOS"));

  const winInstalled = commandInvocation("tela --version", {
    platform: "win32", home: "C:\\Users\\fixture", cwd: "D:\\project", workspaceRoot: "D:\\project",
    environment: { Path: "C:\\Windows\\System32", SystemRoot: "C:\\Windows" },
    execPath: "C:\\Users\\fixture\\AppData\\Local\\Tela\\bin\\tela.exe",
  });
  const winPaths = winInstalled.env.PATH!.split(";");
  expect(winPaths.at(-1)).toBe("C:\\Users\\fixture\\AppData\\Local\\Tela\\bin");

  const devBun = commandInvocation("tela --version", {
    platform: "darwin", home: "/home/fixture", cwd: "/project", workspaceRoot: "/project",
    environment: { PATH: "/usr/bin:/bin" },
    execPath: "/custom/dev-bun/bin/bun",
  });
  expect(devBun.env.PATH!.split(":")).not.toContain("/custom/dev-bun/bin");
});
