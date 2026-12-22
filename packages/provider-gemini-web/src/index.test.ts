import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  GEMINI_WEB_ENTRYPOINT,
  GeminiWebProfileManager,
  resolveGeminiWebProfile,
  type GeminiCookieSession,
} from "./index";

test("resolves a Gemini-only profile id, persistent partition and userData directory", () => {
  const profile = resolveGeminiWebProfile({ slot: 2, homeDirectory: "/Users/test", platform: "darwin", environment: {} });
  expect(profile.profileId).toBe("Profile2-Gemini-Tela");
  expect(profile.userDataDir).toBe(join(resolve("/Users/test"), "Library", "Application Support", "Tela", "Gemini-Profile2"));
  expect(profile.partition).toMatch(/^persist:tela-gemini-[a-f0-9]{24}$/);
  expect(profile.entrypoint).toBe(GEMINI_WEB_ENTRYPOINT);
  expect(profile.partition).not.toContain("chatgpt");
});

test("uses the configured profile root and expands a home-relative path", () => {
  const profile = resolveGeminiWebProfile({ slot: "1", profileRoot: "~/Tela Profiles", homeDirectory: "/Users/test" });
  expect(profile.profileRoot).toBe(join(resolve("/Users/test"), "Tela Profiles"));
  expect(profile.userDataDir).toBe(join(resolve("/Users/test"), "Tela Profiles", "Gemini-Profile1"));
});

test("uses Tela's platform data root when no profile root is configured", () => {
  const profile = resolveGeminiWebProfile({ slot: 1, homeDirectory: "/home/test", platform: "linux", environment: {} });
  expect(profile.profileRoot).toBe(join(resolve("/home/test"), ".local", "share", "tela", "profiles"));
});

test("rejects profile slots outside the supported range", () => {
  expect(() => resolveGeminiWebProfile({ slot: 0, profileRoot: "/tmp/tela" })).toThrow("integer from 1 to 99");
  expect(() => resolveGeminiWebProfile({ slot: "1.5", profileRoot: "/tmp/tela" })).toThrow("integer from 1 to 99");
});

test("detects login from Google session cookie names without reading cookie values", async () => {
  const manager = new GeminiWebProfileManager({ profileRoot: "/tmp/tela-gemini-test" });
  const signedIn: GeminiCookieSession = { cookies: { async get() { return [{ name: "__Secure-1PSID" }]; } } };
  const signedOut: GeminiCookieSession = { cookies: { async get() { return [{ name: "NID" }]; } } };
  const unavailable: GeminiCookieSession = { cookies: { async get() { throw new Error("session unavailable"); } } };
  expect(await manager.inspectLogin(signedIn)).toBe("signed_in");
  expect(await manager.inspectLogin(signedOut)).toBe("signed_out");
  expect(await manager.inspectLogin(unavailable)).toBe("unknown");
});

test("persists verified login without recording fake connector confirmation while reading historical connectorStatus", () => {
  const root = mkdtempSync(join(tmpdir(), "tela-gemini-profile-"));
  try {
    const manager = new GeminiWebProfileManager({ profileRoot: root });
    const profile = manager.resolve(1);
    expect(() => manager.saveSetup(profile, { loginStatus: "signed_out" }))
      .toThrow("verified Google login");
    const saved = manager.saveSetup(profile, { loginStatus: "signed_in" });
    expect(saved.connectorStatus).toBeUndefined();
    expect(manager.readSavedState(profile)).toEqual(saved);
    const raw = JSON.parse(readFileSync(profile.statePath, "utf8")) as Record<string, unknown>;
    expect(raw).toMatchObject({ profileId: "Profile1-Gemini-Tela", loginStatus: "signed_in" });
    expect("connectorStatus" in raw).toBe(false);

    // Existing saved records with an earlier real connectorStatus remain readable.
    writeFileSync(profile.statePath, JSON.stringify({
      version: 1, slot: 1, profileId: "Profile1-Gemini-Tela",
      loginStatus: "signed_in", connectorStatus: "user_confirmed", verifiedAt: "2026-12-08T00:00:00Z",
    }));
    expect(manager.readSavedState(profile)).toMatchObject({
      profileId: "Profile1-Gemini-Tela", loginStatus: "signed_in", connectorStatus: "user_confirmed",
    });

    writeFileSync(profile.statePath, JSON.stringify({
      version: 1, slot: 1, profileId: "Profile1-Gemini-Tela",
      loginStatus: "signed_in", connectorStatus: "unknown", verifiedAt: "2026-12-08T00:00:00Z",
    }));
    expect(() => manager.readSavedState(profile)).toThrow("does not match this profile");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
