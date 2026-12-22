import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isCliRefusalError } from "@tela/core";
import {
  acquireProductActivity,
  observeProductActivity,
  ProductActivityActiveError,
  productActivityPath,
  releaseProductActivity,
} from "./activity";

describe("product activity lease", () => {
  test("one live Web broker blocks a duplicate owner until exact release", () => {
    const root = mkdtempSync(join(tmpdir(), "tela-activity-"));
    const path = productActivityPath(root, "web-broker", "gemini-1");
    try {
      const record = acquireProductActivity({ path, installId: "install-1", kind: "web-broker", scope: "gemini-1" });
      expect(observeProductActivity({ path, installId: "install-1", kind: "web-broker", scope: "gemini-1" })).toBe("active");
      let caught: unknown;
      try {
        acquireProductActivity({ path, installId: "install-1", kind: "web-broker", scope: "gemini-1" });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ProductActivityActiveError);
      expect(isCliRefusalError(caught)).toBe(true);
      expect((caught as Error).message).toContain("already active");
      releaseProductActivity({ path, expected: record });
      expect(observeProductActivity({ path, installId: "install-1", kind: "web-broker", scope: "gemini-1" })).toBe("missing");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("foreign activity state is preserved instead of overwritten", () => {
    const root = mkdtempSync(join(tmpdir(), "tela-activity-drift-"));
    const path = productActivityPath(root, "web-broker", "gemini-1");
    try {
      const record = acquireProductActivity({ path, installId: "foreign", kind: "web-broker", scope: "gemini-1" });
      expect(observeProductActivity({ path, installId: "install-1", kind: "web-broker", scope: "gemini-1" })).toBe("drift");
      expect(() => acquireProductActivity({ path, installId: "install-1", kind: "web-broker", scope: "gemini-1" }))
        .toThrow("different ownership");
      releaseProductActivity({ path, expected: record });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("malformed lock state fails closed instead of being overwritten", () => {
    const root = mkdtempSync(join(tmpdir(), "tela-activity-unsafe-"));
    const path = productActivityPath(root, "web-broker", "gemini-1");
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "not-json", { flag: "wx" });
      expect(() => acquireProductActivity({ path, installId: "install-1", kind: "web-broker", scope: "gemini-1" })).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
