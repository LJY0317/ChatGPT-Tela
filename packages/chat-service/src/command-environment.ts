import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { windowsCommandLine } from "./windows-command";

// Commands need the user's filesystem, locale and toolchain context, not
// provider credentials, service configuration or shell startup hooks.
const commonVariables = [
  "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "TMP", "TEMP",
  "TERM", "COLORTERM", "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE",
  "LC_COLLATE", "LC_MESSAGES", "LC_MONETARY", "LC_NUMERIC", "LC_TIME",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
  "BUN_INSTALL", "CARGO_HOME", "RUSTUP_HOME", "VOLTA_HOME", "PNPM_HOME",
] as const;
const windowsVariables = [
  "USERPROFILE", "USERNAME", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA",
  "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "PROGRAMDATA",
  "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "COMSPEC", "PATHEXT", "OS",
] as const;

interface CommandContext {
  readonly cwd: string;
  readonly workspaceRoot: string;
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  readonly environment?: Readonly<NodeJS.ProcessEnv>;
  readonly execPath?: string;
}

/** Resolve one command without invoking user startup code or probing for tools. */
export function commandInvocation(command: string, context: CommandContext) {
  const windows = (context.platform ?? process.platform) === "win32";
  const platform = context.platform ?? process.platform;
  const path = windows ? win32 : posix;
  const home = context.home ?? homedir();
  const source = context.environment ?? process.env;
  const get = (key: string) => windows
    ? source[Object.keys(source).find(name => name.toUpperCase() === key) ?? key]
    : source[key];
  const env: NodeJS.ProcessEnv = {};
  for (const key of windows ? [...commonVariables, ...windowsVariables] : commonVariables) {
    const value = get(key);
    if (value !== undefined) env[key] = value;
  }
  if (windows) env.USERPROFILE ??= home;
  else env.HOME ??= home;

  const entries: string[] = [];
  const seen = new Set<string>();
  const add = (entry: string) => {
    if (windows && entry.startsWith('"') && entry.endsWith('"')) entry = entry.slice(1, -1);
    // Empty and relative inherited entries would resolve against a different
    // directory in the command than they did in the daemon.
    if (!path.isAbsolute(entry) || entry.includes(path.delimiter)) return;
    const key = windows ? entry.toLowerCase() : entry;
    if (!seen.has(key)) {
      seen.add(key);
      entries.push(entry);
    }
  };
  const addUnder = (base: string | undefined, ...parts: string[]) => {
    if (base && path.isAbsolute(base)) add(path.join(base, ...parts));
  };

  // Match project tool selection from the requested directory and approved root.
  addUnder(context.cwd, "node_modules", ".bin");
  addUnder(context.workspaceRoot, "node_modules", ".bin");
  // A background service inherits only the OS directories. Keep those last, as a
  // login shell does, so old system tools do not hide the user's installed ones.
  const systemDirectories = windows ? [] : ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  for (const entry of (get("PATH") ?? "").split(path.delimiter)) {
    if (!systemDirectories.includes(entry)) add(entry);
  }

  // Standard user-installed toolchains, including explicit installation roots
  // supplied by the existing process environment. Version managers with other
  // layouts can supply PATH themselves or be invoked explicitly by the project.
  addUnder(env.BUN_INSTALL ?? path.join(home, ".bun"), "bin");
  addUnder(env.CARGO_HOME ?? path.join(home, ".cargo"), "bin");
  addUnder(env.VOLTA_HOME ?? path.join(home, ".volta"), "bin");
  addUnder(env.PNPM_HOME);
  addUnder(home, ".local", "bin");
  addUnder(home, "bin");
  if (windows) {
    addUnder(env.APPDATA, "npm");
    addUnder(env.LOCALAPPDATA, "Microsoft", "WindowsApps");
    addUnder(env.LOCALAPPDATA, "Programs", "nodejs");
    addUnder(env.PROGRAMFILES, "nodejs");
    addUnder(env["PROGRAMFILES(X86)"], "nodejs");
    const systemRoot = env.SYSTEMROOT ?? env.WINDIR;
    addUnder(systemRoot, "System32");
    addUnder(systemRoot);
    env.PATHEXT ??= ".COM;.EXE;.BAT;.CMD";
  } else {
    if (platform === "darwin") {
      for (const dir of ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/opt/local/bin", "/opt/local/sbin"]) add(dir);
    } else if (platform === "linux") {
      addUnder(home, ".linuxbrew", "bin");
      add("/home/linuxbrew/.linuxbrew/bin");
    }
    for (const dir of ["/usr/local/bin", "/usr/local/sbin", ...systemDirectories]) add(dir);
  }
  const execPath = context.execPath ?? process.execPath;
  const execName = path.basename(execPath).toLowerCase();
  if (windows ? execName === "tela.exe" : execName === "tela") add(path.dirname(execPath));
  env.PATH = entries.join(path.delimiter);
  return windows
    ? { executable: env.COMSPEC || "cmd.exe", args: ["/d", "/s", "/c", windowsCommandLine(command)], env }
    : { executable: "/bin/sh", args: ["-c", command], env };
}
