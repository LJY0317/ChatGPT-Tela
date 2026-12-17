import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseProductConfig, readProductConfig, resolveProductConfigPath, writeProductConfig } from "./product-config";

describe("product-native config", () => {
  test("stores canonical config under the product config root with no browser-profile dependency", () => {
    const root = mkdtempSync(join(tmpdir(), "tela-product-config-"));
    try {
      const path = resolveProductConfigPath({ platform: "linux", home: root, environment: {} });
      expect(path).toBe(join(root, ".config", "tela", "product-v1.json"));
      writeProductConfig({
        version: 1,
        exposure: { kind: "tailscale-funnel", publicUrl: "https://example.invalid/tela/", localPort: 18743,
          authentication: "none", allowUnauthenticatedPublicEndpoint: true, tailscaleCli: "tailscale" },
      }, path);
      expect(readProductConfig(path)).toEqual({
        version: 1,
        exposure: { kind: "tailscale-funnel", publicUrl: "https://example.invalid/tela", localPort: 18743,
          authentication: "none", allowUnauthenticatedPublicEndpoint: true, tailscaleCli: "tailscale" },
      });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("reads only known saved settings, rejects unknown input including nested fields", () => {
    const root = mkdtempSync(join(tmpdir(), "tela-config-retired-selector-"));
    try {
      const base = { version: 1, exposure: { kind: "existing-https", publicUrl: "https://example.invalid/tela",
        localPort: 18743, authentication: "none", allowUnauthenticatedPublicEndpoint: true } } as const;
      expect(parseProductConfig(base)).toEqual(base);
      expect(() => parseProductConfig({ ...base, unknownSetting: "stable" })).toThrow("unknown fields");
      const path = join(root, "product-v1.json");
      const previous = { ...base, unknownSetting: { value: "unused" }, anotherUnknown: true, exposure: { ...base.exposure, unknownNested: true } };
      writeFileSync(path, JSON.stringify(previous));
      expect(readProductConfig(path)).toEqual(base);
      expect(() => parseProductConfig(previous)).toThrow("unknown fields");
      writeProductConfig(readProductConfig(path), path);
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(base);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("preserves externally managed endpoint paths until the operator updates the proxy", () => {
    const config = parseProductConfig({ version: 1, exposure: {
      kind: "existing-https", publicUrl: "https://example.invalid/tela", localPort: 18743,
      authentication: "none", allowUnauthenticatedPublicEndpoint: true,
    } });
    expect(config.exposure.publicUrl).toBe("https://example.invalid/tela");
  });

  test("canonical parser rejects legacy and unknown fields instead of silently carrying compatibility forever", () => {
    const base = {
      version: 1,

      exposure: { kind: "existing-https", publicUrl: "https://example.invalid/mcp", localPort: 18743,
        authentication: "none", allowUnauthenticatedPublicEndpoint: true },
    };
    expect(() => parseProductConfig({ ...base, launcherCli: "/legacy" })).toThrow("unknown fields");
    expect(() => parseProductConfig({ ...base, nativeTarget: { kind: "default-desktop" } })).toThrow("unknown fields");
    expect(() => parseProductConfig({ ...base, surprise: true })).toThrow("unknown fields");
  });

  test("rejects URL query/credentials", () => {
    const root = mkdtempSync(join(tmpdir(), "tela-product-config-unsafe-"));
    try {
      expect(() => parseProductConfig({
        version: 1,
        exposure: { kind: "existing-https", publicUrl: "https://example.invalid/mcp?secret=x", localPort: 18743,
          authentication: "none", allowUnauthenticatedPublicEndpoint: true },
      })).toThrow();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("config file itself must be a regular non-symlink file", () => {
    const root = mkdtempSync(join(tmpdir(), "tela-product-config-file-"));
    const path = join(root, "product-v1.json");
    mkdirSync(path);
    try { expect(() => readProductConfig(path)).toThrow("unsafe"); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
});

test("OAuth product exposure cannot silently opt into unauthenticated access", () => {
  const config = { version: 1, exposure: {
    kind: "existing-https", publicUrl: "https://example.test/tela", localPort: 18743,
    authentication: "oauth", allowUnauthenticatedPublicEndpoint: false,
  } };
  expect(parseProductConfig(config).exposure).toMatchObject({ authentication: "oauth", allowUnauthenticatedPublicEndpoint: false });
  expect(() => parseProductConfig({ ...config, exposure: { ...config.exposure, allowUnauthenticatedPublicEndpoint: true } })).toThrow();
  expect(() => parseProductConfig({ ...config, exposure: { ...config.exposure, authentication: "none" } })).toThrow();
});
