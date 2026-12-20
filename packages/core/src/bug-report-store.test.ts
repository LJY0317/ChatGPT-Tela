import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import {
  BUG_REPORT_LIMITS,
  createBugReport,
  listBugReports,
  readBugReport,
  resolveBugReport,
  writeDiagnosticIncident,
} from "./index";

const ENV = {
  productVersion: "1.2.3",
  edition: "full" as const,
  platform: "win32",
  arch: "x64",
  osRelease: "10.0.22631",
};

function fixture(): string {
  return mkdtempSync(join(tmpdir(), "tela-bug-store-"));
}

test("createBugReport stores owned private JSON, redacts secrets, and never leaks local paths", () => {
  const root = fixture();
  try {
    const keyBlock = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAt\n-----END RSA PRIVATE KEY-----";
    const body = [
      "Authorization: Bearer top-secret-token",
      "Cookie: session=abc123; theme=dark",
      "OpenAI: sk-1234567890abcdef123456",
      "GitHub: ghp_1234567890abcdefghij1234567890abcd",
      "GitHubOAuth: gho_1234567890abcdefghij1234567890abcd",
      "GitHubPat: github_pat_1234567890_abcdefghij1234567890",
      "Google: AIzaSyD1234567890abcdefghij1234567890",
      "Standalone: Bearer another_secret_value",
      keyBlock,
    ].join("\n");

    const created = createBugReport(root, {
      title: "Token leak sk-abcdef12345678901234 in web ask",
      body,
      environment: ENV,
    });

    expect(Object.keys(created).sort()).toEqual([
      "createdAt",
      "linkedDiagnosticRefs",
      "redactedCount",
      "ref",
      "status",
    ]);
    expect(created.ref).toMatch(/^bug_[0-9a-f-]{36}$/);
    expect(created.status).toBe("open");
    expect(created.redactedCount).toBe(10);
    expect(JSON.stringify(created)).not.toContain(root);

    const filePath = join(root, "reports", `${created.ref}.json`);
    expect(existsSync(filePath)).toBe(true);
    if (process.platform !== "win32") {
      expect(lstatSync(join(root, "reports")).mode & 0o777).toBe(0o700);
      expect(lstatSync(filePath).mode & 0o777).toBe(0o600);
    }

    const raw = readFileSync(filePath, "utf8");
    expect(raw).not.toContain("top-secret-token");
    expect(raw).not.toContain("session=abc123");
    expect(raw).not.toContain("sk-1234567890abcdef123456");
    expect(raw).not.toContain("sk-abcdef12345678901234");
    expect(raw).not.toContain("ghp_1234567890");
    expect(raw).not.toContain("gho_1234567890");
    expect(raw).not.toContain("github_pat_1234567890");
    expect(raw).not.toContain("AIzaSyD1234567890");
    expect(raw).not.toContain("another_secret_value");
    expect(raw).not.toContain("MIIEowIBAAKCAQEAt");
    expect(raw).toContain("[REDACTED PRIVATE KEY]");
    expect(raw).toContain("Authorization: [REDACTED]");
    expect(raw).toContain("Cookie: [REDACTED]");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ownership mismatch and symlinked report targets are rejected", () => {
  const root = fixture();
  const outside = fixture();
  try {
    writeFileSync(join(root, "ownership.json"), JSON.stringify({ owner: "foreign-app", schemaVersion: 1 }));
    expect(() => createBugReport(root, { title: "x", body: "y", environment: ENV })).toThrow("ownership mismatch");
    expect(() => listBugReports(root)).toThrow("ownership mismatch");

    const validRoot = join(outside, "valid");
    const created = createBugReport(validRoot, { title: "valid", body: "body", environment: ENV });
    const fakeRef = "bug_00000000-0000-4000-8000-000000000001";
    const outsideFile = join(outside, "target.json");
    writeFileSync(outsideFile, JSON.stringify({ owner: "tela-diagnostics-v1", schemaVersion: 1, ref: fakeRef }));
    try {
      symlinkSync(outsideFile, join(validRoot, "reports", `${fakeRef}.json`));
      expect(() => readBugReport(validRoot, fakeRef)).toThrow("unsafe bug report");
      expect(listBugReports(validRoot).reports.map(r => r.ref)).toEqual([created.ref]);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EPERM" && code !== "EACCES") throw error;
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("createBugReport links existing incident structural summary and marks missing refs", () => {
  const root = fixture();
  try {
    const existingRef = writeDiagnosticIncident(root, {
      stage: "provider_submit",
      observedAt: "2026-12-20T09:00:00.000Z",
      timeline: [],
      occurrences: 3,
    });
    const missingRef = "incident_00000000-0000-4000-8000-000000000099";

    const created = createBugReport(root, {
      title: "Submit failed",
      body: "Details",
      environment: ENV,
      refs: [existingRef, missingRef, existingRef],
    });

    expect(created.linkedDiagnosticRefs).toEqual([
      {
        ref: existingRef,
        found: true,
        stage: "provider_submit",
        symptom: "unknown",
        observedAt: "2026-12-20T09:00:00.000Z",
        occurrences: 3,
      },
      { ref: missingRef, found: false },
    ]);

    expect(() => createBugReport(root, {
      title: "Bad ref",
      body: "Details",
      environment: ENV,
      refs: ["not-a-ref"],
    })).toThrow("invalid --ref");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveBugReport preserves immutable fields and filters cleanly in listBugReports", () => {
  const root = fixture();
  try {
    const t0 = Date.parse("2026-12-01T00:00:00.000Z");
    const first = createBugReport(root, { title: "First", body: "Body 1", environment: ENV, now: t0 });
    const second = createBugReport(root, { title: "Second", body: "Body 2", environment: ENV, now: t0 + 1000 });

    const resolved = resolveBugReport(root, {
      ref: first.ref,
      note: "Fixed with Bearer secret-token-value",
      now: t0 + 2000,
    });
    expect(resolved).toEqual({
      ref: first.ref,
      status: "resolved",
      resolvedAt: new Date(t0 + 2000).toISOString(),
      note: "Fixed with Bearer [REDACTED]",
    });

    const full = readBugReport(root, first.ref);
    expect(full.title).toBe("First");
    expect(full.body).toBe("Body 1");
    expect(full.createdAt).toBe(first.createdAt);
    expect(full.environment).toEqual(ENV);

    expect(listBugReports(root, { now: t0 + 3000 }).reports.map(r => r.ref)).toEqual([second.ref]);
    expect(listBugReports(root, { status: "resolved", now: t0 + 3000 }).reports.map(r => r.ref)).toEqual([first.ref]);
    expect(listBugReports(root, { status: "all", limit: 1, now: t0 + 3000 }).reports.map(r => r.ref)).toEqual([second.ref]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("retention enforces body limit, age expiry, count cap, and total byte cap with resolved-first eviction", () => {
  const root = fixture();
  try {
    expect(() => createBugReport(root, {
      title: "Too large",
      body: "a".repeat(BUG_REPORT_LIMITS.bodyBytes + 1),
      environment: ENV,
    })).toThrow("exceeds");

    // Age expiry: resolved > 30d expires, open <= 90d survives, open > 90d expires.
    const day = 86400000;
    const base = Date.parse("2026-01-01T00:00:00.000Z");
    const oldOpen = createBugReport(root, { title: "Old open", body: "x", environment: ENV, now: base });
    const midOpen = createBugReport(root, { title: "Mid open", body: "x", environment: ENV, now: base + 50 * day });
    const oldResolved = createBugReport(root, { title: "Old resolved", body: "x", environment: ENV, now: base + 55 * day });
    resolveBugReport(root, { ref: oldResolved.ref, now: base + 56 * day });

    const after95d = listBugReports(root, { status: "all", now: base + 95 * day });
    expect(after95d.reports.map(r => r.ref)).toEqual([midOpen.ref]);
    expect(() => readBugReport(root, oldOpen.ref)).toThrow("not found");
    expect(() => readBugReport(root, oldResolved.ref)).toThrow("not found");

    // Count cap (200): resolved reports are evicted before open reports.
    const countRoot = fixture();
    try {
      const t = Date.parse("2026-12-01T00:00:00.000Z");
      const oldestOpen = createBugReport(countRoot, { title: "Oldest open", body: "keep", environment: ENV, now: t });
      const resolvedOlder = createBugReport(countRoot, { title: "Resolved older", body: "drop", environment: ENV, now: t + 10 });
      resolveBugReport(countRoot, { ref: resolvedOlder.ref, now: t + 20 });
      for (let i = 0; i < BUG_REPORT_LIMITS.maxCount - 1; i++) {
        createBugReport(countRoot, { title: `Open ${i}`, body: "x", environment: ENV, now: t + 100 + i });
      }
      const listed = listBugReports(countRoot, { status: "all", limit: BUG_REPORT_LIMITS.maxCount, now: t + 1000 });
      expect(listed.total).toBe(BUG_REPORT_LIMITS.maxCount);
      expect(() => readBugReport(countRoot, resolvedOlder.ref)).toThrow("not found");
      expect(readBugReport(countRoot, oldestOpen.ref).ref).toBe(oldestOpen.ref);
    } finally {
      rmSync(countRoot, { recursive: true, force: true });
    }

    // Total byte cap (32 MiB): ~240 KiB bodies exceed 32 MiB well before 200 count.
    const byteRoot = fixture();
    try {
      const t = Date.parse("2026-12-01T00:00:00.000Z");
      const bigBody = "b".repeat(240 * 1024);
      const firstBig = createBugReport(byteRoot, { title: "First big", body: bigBody, environment: ENV, now: t });
      for (let i = 1; i <= 145; i++) {
        createBugReport(byteRoot, { title: `Big ${i}`, body: bigBody, environment: ENV, now: t + i * 1000 });
      }
      const listed = listBugReports(byteRoot, { status: "all", limit: 200, now: t + 200000 });
      expect(listed.total).toBeLessThan(146);
      expect(() => readBugReport(byteRoot, firstBig.ref)).toThrow("not found");
    } finally {
      rmSync(byteRoot, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
