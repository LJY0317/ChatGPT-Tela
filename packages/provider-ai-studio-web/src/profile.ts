import { mkdirSync, lstatSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { PRODUCT_IDENTIFIERS, readTelaEnv } from "@tela/core";
import { browserProfileIdentity } from "@tela/browser-host";

export const AI_STUDIO_WEB_ENTRYPOINT = "https://aistudio.google.com/prompts/new_chat";

export interface AiStudioProfileOptions {
  readonly profileRoot?: string;
  readonly platform?: NodeJS.Platform;
  readonly homeDirectory?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
}

export interface AiStudioWebProfile {
  readonly slot: number;
  readonly profileId: string;
  readonly partition: string;
  readonly userDataDir: string;
  readonly entrypoint: string;
}

export type AiStudioLoginStatus = "signed_in" | "signed_out" | "unknown";

export function resolveAiStudioWebProfile(
  input: AiStudioProfileOptions & { readonly slot: number },
): AiStudioWebProfile {
  const { slot } = input;
  if (!Number.isSafeInteger(slot) || slot < 1 || slot > 99) {
    throw new Error("AI Studio profile slot must be an integer from 1 to 99");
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
  const identity = browserProfileIdentity("Profile" + slot + "-AI-Studio-Tela");
  return Object.freeze({ ...identity, slot, userDataDir: join(root, "AI-Studio-Profile" + slot),
    entrypoint: AI_STUDIO_WEB_ENTRYPOINT });
}

export function ensureAiStudioUserDataDirectory(profile: AiStudioWebProfile): void {
  mkdirSync(profile.userDataDir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(profile.userDataDir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("AI Studio user data path must be a real directory");
}

export async function inspectAiStudioLogin(session: {
  readonly cookies: { get(filter: { readonly url: string }): Promise<readonly { readonly name: string }[]> };
}): Promise<AiStudioLoginStatus> {
  try {
    const cookies = await session.cookies.get({ url: AI_STUDIO_WEB_ENTRYPOINT });
    return cookies.some(cookie => /^(?:SID|HSID|SSID|APISID|SAPISID|__Secure-[13]PSID(?:TS)?)$/.test(cookie.name))
      ? "signed_in" : "signed_out";
  } catch { return "unknown"; }
}

export function aiStudioLoginGuidance(slot: number): string {
  return "Google login is required in the AI Studio profile. Run tela web connect --provider ai-studio" + (slot === 1 ? "" : " --slot " + slot);
}
