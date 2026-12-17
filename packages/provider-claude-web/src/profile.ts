import { mkdirSync, lstatSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { PRODUCT_IDENTIFIERS, readTelaEnv } from "@tela/core";
import { browserProfileIdentity } from "@tela/browser-host";

export const CLAUDE_WEB_ENTRYPOINT = "https://claude.ai/new";

export interface ClaudeProfileOptions {
  readonly profileRoot?: string;
  readonly platform?: NodeJS.Platform;
  readonly homeDirectory?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
}

export interface ClaudeWebProfile {
  readonly slot: number;
  readonly profileId: string;
  readonly partition: string;
  readonly userDataDir: string;
  readonly entrypoint: string;
}

export type ClaudeLoginStatus = "signed_in" | "signed_out" | "unknown";

export function resolveClaudeWebProfile(
  input: ClaudeProfileOptions & { readonly slot: number },
): ClaudeWebProfile {
  const { slot } = input;
  if (!Number.isSafeInteger(slot) || slot < 1 || slot > 99) {
    throw new Error("Claude profile slot must be an integer from 1 to 99");
  }
  const home = resolve(input.homeDirectory ?? homedir());
  const env = input.environment ?? process.env;
  const platform = input.platform ?? process.platform;
  const explicit = (input.profileRoot ?? readTelaEnv(env, "PROFILE_ROOT"))?.trim();
  const root = explicit
    ? resolve(explicit.startsWith("~/") ? join(home, explicit.slice(2)) : explicit)
    : platform === "darwin"
      ? join(home, "Library", "Application Support", PRODUCT_IDENTIFIERS.dataDirectory)
      : platform === "win32"
        ? join(env.APPDATA?.trim() || join(home, "AppData", "Roaming"), PRODUCT_IDENTIFIERS.dataDirectory)
        : join(env.XDG_DATA_HOME?.trim() || join(home, ".local", "share"), PRODUCT_IDENTIFIERS.xdgDirectory, "profiles");
  const identity = browserProfileIdentity("Profile" + slot + "-Claude-Tela");
  return Object.freeze({ ...identity, slot, userDataDir: join(root, "Claude-Profile" + slot),
    entrypoint: CLAUDE_WEB_ENTRYPOINT });
}

export function ensureClaudeUserDataDirectory(profile: ClaudeWebProfile): void {
  mkdirSync(profile.userDataDir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(profile.userDataDir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Claude user data path must be a real directory");
}

export async function inspectClaudeLogin(session: {
  readonly cookies: { get(filter: { readonly url: string }): Promise<readonly { readonly name: string }[]> };
}): Promise<ClaudeLoginStatus> {
  try {
    const cookies = await session.cookies.get({ url: CLAUDE_WEB_ENTRYPOINT });
    return cookies.some(cookie => /^sessionKey$/.test(cookie.name))
      ? "signed_in" : "signed_out";
  } catch { return "unknown"; }
}

export function claudeLoginGuidance(slot: number): string {
  return "Claude login is required in the Claude profile. Run tela web connect --provider claude" + (slot === 1 ? "" : " --slot " + slot);
}
