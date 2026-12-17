import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PRODUCT_IDENTIFIERS, readTelaEnv } from "@tela/core";
import { GEMINI_WEB_ENTRYPOINT } from "./chat";

export { GEMINI_WEB_ENTRYPOINT } from "./chat";

export type GeminiLoginStatus = "signed_in" | "signed_out" | "unknown";

export interface GeminiWebProfile {
  readonly slot: number;
  readonly profileId: string;
  readonly profileRoot: string;
  readonly userDataDir: string;
  readonly partition: string;
  readonly statePath: string;
  readonly entrypoint: string;
}

export interface GeminiWebProfileState {
  readonly version: 1;
  readonly slot: number;
  readonly profileId: string;
  readonly loginStatus: "signed_in";
  readonly connectorStatus: "user_confirmed";
  readonly verifiedAt: string;
}

export interface GeminiCookieSession {
  readonly cookies: {
    get(filter: { readonly url: string }): Promise<readonly { readonly name: string }[]>;
  };
}

export interface GeminiWebProfileManagerOptions {
  readonly profileRoot?: string;
  readonly platform?: NodeJS.Platform;
  readonly homeDirectory?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
}

const GOOGLE_SESSION_COOKIE_NAMES = new Set([
  "SID", "HSID", "SSID", "APISID", "SAPISID", "__Secure-1PSID", "__Secure-1PSIDTS",
  "__Secure-3PSID", "__Secure-3PSIDTS",
]);

function parseSlot(value: string | number): number {
  const slot = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(slot) || slot < 1 || slot > 99) {
    throw new Error("Gemini profile slot must be an integer from 1 to 99");
  }
  return slot;
}

function resolveProfileRoot(input: GeminiWebProfileManagerOptions = {}): string {
  const platform = input.platform ?? process.platform;
  const home = resolve(input.homeDirectory ?? homedir());
  const environment = input.environment ?? process.env;
  const explicit = input.profileRoot ?? readTelaEnv(environment, "PROFILE_ROOT");
  if (explicit?.trim()) {
    const value = explicit.trim();
    return resolve(value.startsWith("~/") ? join(home, value.slice(2)) : value);
  }
  if (platform === "darwin") return join(home, "Library", "Application Support", PRODUCT_IDENTIFIERS.dataDirectory);
  if (platform === "win32") {
    const appData = environment.APPDATA?.trim();
    return join(appData ? resolve(appData) : join(home, "AppData", "Roaming"), PRODUCT_IDENTIFIERS.dataDirectory);
  }
  const xdg = environment.XDG_DATA_HOME?.trim();
  return join(xdg ? resolve(xdg) : join(home, ".local", "share"), PRODUCT_IDENTIFIERS.xdgDirectory, "profiles");
}

function geminiPartition(profileId: string): string {
  const normalized = profileId.trim();
  if (!normalized || normalized.length > 512 || /[\u0000-\u001f\u007f]/.test(normalized)) {
    throw new Error("Gemini Electron profile id is invalid");
  }
  const digest = createHash("sha256").update(normalized).digest("hex").slice(0, 24);
  return `persist:tela-gemini-${digest}`;
}

export function resolveGeminiWebProfile(input: GeminiWebProfileManagerOptions & { readonly slot: string | number }): GeminiWebProfile {
  const slot = parseSlot(input.slot);
  const home = resolve(input.homeDirectory ?? homedir());
  const rawRoot = input.profileRoot ?? resolveProfileRoot(input);
  const profileRoot = resolve(rawRoot.startsWith("~/") ? join(home, rawRoot.slice(2)) : rawRoot);
  const profileId = `Profile${slot}-Gemini-Tela`;
  return Object.freeze({
    slot,
    profileId,
    profileRoot,
    userDataDir: join(profileRoot, `Gemini-Profile${slot}`),
    partition: geminiPartition(profileId),
    statePath: join(profileRoot, "gemini-profiles", `Profile${slot}.json`),
    entrypoint: GEMINI_WEB_ENTRYPOINT,
  });
}

function readState(profile: GeminiWebProfile): GeminiWebProfileState | undefined {
  if (!existsSync(profile.statePath)) return undefined;
  const stat = lstatSync(profile.statePath);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Gemini profile state must be a regular file");
  const value: unknown = JSON.parse(readFileSync(profile.statePath, "utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Gemini profile state is invalid");
  const record = value as Partial<GeminiWebProfileState>;
  if (record.version !== 1 || record.slot !== profile.slot || record.profileId !== profile.profileId
    || record.loginStatus !== "signed_in" || record.connectorStatus !== "user_confirmed"
    || typeof record.verifiedAt !== "string" || !record.verifiedAt) {
    throw new Error("Gemini profile state does not match this profile");
  }
  return Object.freeze(record as GeminiWebProfileState);
}

export class GeminiWebProfileManager {
  private readonly options: GeminiWebProfileManagerOptions;

  constructor(options: GeminiWebProfileManagerOptions = {}) {
    this.options = options;
  }

  resolve(slot: string | number): GeminiWebProfile {
    return resolveGeminiWebProfile({ ...this.options, slot });
  }

  ensureUserDataDirectory(profile: GeminiWebProfile): void {
    mkdirSync(profile.userDataDir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(profile.userDataDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Gemini user data path must be a real directory");
  }

  async inspectLogin(session: GeminiCookieSession): Promise<GeminiLoginStatus> {
    try {
      const cookies = await session.cookies.get({ url: GEMINI_WEB_ENTRYPOINT });
      return cookies.some(cookie => GOOGLE_SESSION_COOKIE_NAMES.has(cookie.name)) ? "signed_in" : "signed_out";
    } catch {
      return "unknown";
    }
  }

  saveSetup(profile: GeminiWebProfile, input: { readonly loginStatus: GeminiLoginStatus; readonly connectorConfirmed: boolean }): GeminiWebProfileState {
    if (input.loginStatus !== "signed_in") throw new Error("Gemini setup requires a verified Google login");
    if (!input.connectorConfirmed) throw new Error("Gemini setup requires user confirmation of the Tela Remote connector");
    const record: GeminiWebProfileState = Object.freeze({
      version: 1,
      slot: profile.slot,
      profileId: profile.profileId,
      loginStatus: "signed_in",
      connectorStatus: "user_confirmed",
      verifiedAt: new Date().toISOString(),
    });
    mkdirSync(dirname(profile.statePath), { recursive: true, mode: 0o700 });
    const temporary = `${profile.statePath}.tmp-${process.pid}`;
    writeFileSync(temporary, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
    try { chmodSync(temporary, 0o600); } catch { /* Windows ACLs own permissions there. */ }
    renameSync(temporary, profile.statePath);
    return record;
  }

  readSavedState(profile: GeminiWebProfile): GeminiWebProfileState | undefined {
    return readState(profile);
  }
}

export * from "./model-discovery";
export * from "./chat";
export * from "./connector";
export * from "./approval";
export * from "./task";
export * from "./runtime";
export * from "./history-ui";
