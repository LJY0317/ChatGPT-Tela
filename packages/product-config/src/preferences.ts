import { PRODUCT_BRAND } from "@tela/core";
import { hostname } from "node:os";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { resolveProductPaths, type ProductPathOptions } from "@tela/product-lifecycle";

/** App-owned interface language. An absent value retains the original English UI. */
export type ProductUILanguage = "en" | "ko" | "system";

export interface ProductPreferences {
  readonly version: 1;
  readonly uiLanguage?: ProductUILanguage;
  /** Omitted = OS hostname; empty string = no device suffix. */
  readonly mcpDeviceName?: string;
  readonly mcpLocalDeviceSuffix?: boolean;
}

export const DEFAULT_PRODUCT_PREFERENCES: ProductPreferences = Object.freeze({
  version: 1,
});

export function parseProductPreferences(value: unknown): ProductPreferences {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${PRODUCT_BRAND.name} preferences must be a JSON object`);
  }
  const item = value as Record<string, unknown>;
  if (item.version !== 1) throw new Error(`unsupported ${PRODUCT_BRAND.name} preferences version`);
  const uiLanguage = item.uiLanguage;
  if (uiLanguage !== undefined && uiLanguage !== "en" && uiLanguage !== "ko" && uiLanguage !== "system") {
    throw new Error(`${PRODUCT_BRAND.name} interface language is invalid`);
  }
  const deviceName = item.mcpDeviceName;
  if (deviceName !== undefined && (typeof deviceName !== "string" || deviceName.length > 120 || /[\u0000-\u001f\u007f]/.test(deviceName))) {
    throw Error("MCP device name must be a single line of at most 120 characters");
  }
  const localSuffix = item.mcpLocalDeviceSuffix;
  if (localSuffix !== undefined && typeof localSuffix !== "boolean") throw Error("MCP local device suffix must be boolean");
  return Object.freeze({
    version: 1,
    ...(uiLanguage === undefined ? {} : { uiLanguage: uiLanguage as ProductUILanguage }),
    ...(deviceName === undefined ? {} : { mcpDeviceName: deviceName.trim() }),
    ...(localSuffix === undefined ? {} : { mcpLocalDeviceSuffix: localSuffix }),
  });
}

export function mcpDisplayNames(preferences: ProductPreferences, machineName = hostname()) {
  const deviceName = (preferences.mcpDeviceName ?? machineName.replace(/\.local$/i, "")).replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 120);
  const suffix = deviceName ? ` (${deviceName})` : "";
  return { deviceName, local: PRODUCT_BRAND.localMcp + (preferences.mcpLocalDeviceSuffix ? suffix : ""),
    remote: PRODUCT_BRAND.remoteMcp + suffix };
}

export function resolveProductPreferencesPath(options: ProductPathOptions = {}): string {
  return join(resolveProductPaths(options).configRoot, "preferences-v1.json");
}

export function readProductPreferences(path = resolveProductPreferencesPath()): ProductPreferences {
  if (!existsSync(path)) return DEFAULT_PRODUCT_PREFERENCES;
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`${PRODUCT_BRAND.name} preferences path is unsafe or replaced`);
  let value: unknown;
  try { value = JSON.parse(readFileSync(path, "utf8")) as unknown; }
  catch (error) { throw new Error(`${PRODUCT_BRAND.name} preferences are unreadable`, { cause: error }); }
  return parseProductPreferences(value);
}

export function writeProductPreferences(
  preferences: ProductPreferences,
  path = resolveProductPreferencesPath(),
): void {
  const normalized = parseProductPreferences(preferences);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, `${JSON.stringify(normalized, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
    flag: "wx",
  });
  try { chmodSync(temporary, 0o600); } catch { /* Windows ACLs own permissions there. */ }
  renameSync(temporary, path);
}
