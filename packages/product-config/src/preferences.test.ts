import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  mcpDisplayNames,
  DEFAULT_PRODUCT_PREFERENCES,
  parseProductPreferences,
  readProductPreferences,
  resolveProductPreferencesPath,
  writeProductPreferences,
} from "./preferences";

describe("product preferences", () => {
  test("MCP device labels default to the host name for Remote, remain optional for Local", () => {
    const defaults = DEFAULT_PRODUCT_PREFERENCES;
    expect(mcpDisplayNames(defaults, "Fixture-Mac.local")).toEqual({
      deviceName: "Fixture-Mac", local: "Tela Local", remote: "Tela Remote (Fixture-Mac)",
    });
    const named = parseProductPreferences({ ...defaults, mcpDeviceName: "My laptop", mcpLocalDeviceSuffix: true });
    expect(mcpDisplayNames(named, "unused")).toEqual({
      deviceName: "My laptop", local: "Tela Local (My laptop)", remote: "Tela Remote (My laptop)",
    });
    expect(mcpDisplayNames({ ...named, mcpDeviceName: "" }, "unused")).toEqual({
      deviceName: "", local: "Tela Local", remote: "Tela Remote",
    });
    expect(() => parseProductPreferences({ ...defaults, mcpDeviceName: "bad\nname" })).toThrow("device name");
  });

  test("defaults apply when the preferences file is absent", () => {
    const root = mkdtempSync(join(tmpdir(), "tela-preferences-default-"));
    try {
      const path = resolveProductPreferencesPath({ platform: "linux", home: root, environment: {} });
      expect(readProductPreferences(path)).toEqual(DEFAULT_PRODUCT_PREFERENCES);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  test("interface language roundtrips, defaults to English, and survives unrelated preference updates", () => {
    const root = mkdtempSync(join(tmpdir(), "tela-preferences-language-"));
    const path = join(root, "preferences-v1.json");
    try {
      expect(readProductPreferences(path).uiLanguage ?? "en").toBe("en");
      for (const uiLanguage of ["ko", "system", "en"] as const) {
        writeProductPreferences({ ...readProductPreferences(path), uiLanguage }, path);
        expect(readProductPreferences(path).uiLanguage).toBe(uiLanguage);
      }
      writeProductPreferences({ ...readProductPreferences(path), uiLanguage: "ko" }, path);
      writeFileSync(path, JSON.stringify({ version: 1, uiLanguage: "ko", workProfileConnections: ["default"],
        approvalAutomation: "full_access", approvalDelay: "2s", mcpDeviceName: "My device" }));
      writeProductPreferences({ ...readProductPreferences(path), mcpLocalDeviceSuffix: true }, path);
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
        version: 1, uiLanguage: "ko", mcpDeviceName: "My device", mcpLocalDeviceSuffix: true,
      });
      expect(() => parseProductPreferences({ version: 1, uiLanguage: "fr" })).toThrow("language");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("unused or legacy stored fields including removed approval settings do not block reading preferences", () => {
    expect(parseProductPreferences({
      version: 1,
      approvalAutomation: "full_access",
      approvalDelay: "2s",
      webDelegationLimits: { "2": 3 },
      savedChatAcceptance: { slot: 2, expiresAt: "2099-01-01T00:00:00Z" },
    })).toEqual({ version: 1 });
  });

  test("preferences file must remain a regular non-symlink file", () => {
    const root = mkdtempSync(join(tmpdir(), "tela-preferences-safe-"));
    const target = join(root, "target.json");
    const link = join(root, "preferences-v1.json");
    writeFileSync(target, JSON.stringify(DEFAULT_PRODUCT_PREFERENCES));
    symlinkSync(target, link);
    try { expect(() => readProductPreferences(link)).toThrow("unsafe"); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("directory at preferences path is rejected", () => {
    const root = mkdtempSync(join(tmpdir(), "tela-preferences-directory-"));
    const path = join(root, "preferences-v1.json");
    mkdirSync(path);
    try { expect(() => readProductPreferences(path)).toThrow("unsafe"); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
});
