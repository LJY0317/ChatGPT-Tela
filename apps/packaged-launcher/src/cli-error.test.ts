import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CliRefusalError, isCliRefusalError, ProfileBrowserInUseError, reportCliError as coreReportCliError } from "@tela/core";
import { ProductActivityActiveError } from "@tela/product-lifecycle";
import { startProfileBroker } from "../../cli/src/web-broker";
import { reportCliError } from "./cli-error";

describe("packaged CLI top-level error reporting", () => {
  test("packaged and source entrypoints share the single @tela/core reportCliError handler", () => {
    expect(reportCliError).toBe(coreReportCliError);
  });

  test("expected refusals print one actionable line without stack traces", () => {
    const refusals = [
      new ProfileBrowserInUseError("Gemini profile 1 is busy with a running delegation; try again when it finishes."),
      new ProductActivityActiveError("web-broker", "gemini-1"),
      new CliRefusalError("line one\nline two", { exitCode: 2 }),
    ];

    for (const refusal of refusals) {
      expect(isCliRefusalError(refusal)).toBe(true);
      const lines: string[] = [];
      const unexpected: unknown[] = [];
      const code = reportCliError(refusal, {
        writeStderr: text => { lines.push(text); },
        logUnexpected: error => { unexpected.push(error); },
      });
      expect(code).toBe(refusal.exitCode);
      expect(code).toBeGreaterThan(0);
      expect(unexpected).toEqual([]);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toBe(`${refusal.message}\n`);
      expect(lines[0]!.trim().split("\n")).toHaveLength(1);
      expect(lines[0]).not.toContain("    at ");
    }
  });

  test("unexpected errors preserve full diagnostic logging and exit code 1", () => {
    const bug = new TypeError("unexpected internal invariant failure");
    expect(isCliRefusalError(bug)).toBe(false);
    const lines: string[] = [];
    const unexpected: unknown[] = [];
    const code = reportCliError(bug, {
      writeStderr: text => { lines.push(text); },
      logUnexpected: error => { unexpected.push(error); },
    });
    expect(code).toBe(1);
    expect(lines).toEqual([]);
    expect(unexpected).toEqual([bug]);
  });

  test("packaged CLI entrypoints emit one line without stack traces for expected refusals", () => {
    const fullEntry = resolve(import.meta.dir, "main.ts");
    const chatEntry = resolve(import.meta.dir, "entrypoint-chat.ts");
    const sourceEntry = resolve(import.meta.dir, "../../cli/src/main.ts");

    const cases = [
      { entry: fullEntry, args: ["uninstall", "--unknown-flag"], expected: "unknown uninstall argument: --unknown-flag" },
      { entry: fullEntry, args: ["--not-a-command"], expected: "unknown command: --not-a-command. Use tela --help" },
      { entry: fullEntry, args: ["install"], expected: "choose exactly one of --dry-run or --apply" },
      { entry: fullEntry, args: ["services", "--bad"], expected: "usage: services <start|stop> [chat|gateway] | services restart <chat|gateway>" },
      { entry: fullEntry, args: ["web", "--bad"], expected: "Unknown web command. Use tela web --help" },
      { entry: fullEntry, args: ["web", "ask", "--rotate"], expected: "--rotate requires --session", refusal: true },
      { entry: chatEntry, args: ["web"], expected: "command is not included in Tela Chat" },
      { entry: chatEntry, args: ["local-mcp", "--bad"], expected: "usage: tela local-mcp [config] [--permission full|files|read-only] [--auto-start], or local-mcp [doctor|probe|package <destination>|register|status]" },
      { entry: sourceEntry, args: ["web", "--bad"], expected: "Unknown web command. Use tela web --help" },
      { entry: sourceEntry, args: ["web", "ask", "--slot", "0"], expected: "--slot must be an integer from 1 to 99", refusal: true },
    ];

    for (const item of cases) {
      const result = Bun.spawnSync([process.execPath, item.entry, ...item.args], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const stderr = result.stderr.toString("utf8");
      expect(result.exitCode).toBe(1);
      if (item.refusal) {
        // web ask reports a refusal as JSON on stdout, for agents to act on.
        expect(stderr).toBe("");
        expect(JSON.parse(result.stdout.toString("utf8"))).toMatchObject({ error: "invalid_request",
          message: expect.stringContaining(item.expected), submissionState: "not_submitted" });
        continue;
      }
      expect(stderr).toBe(`${item.expected}\n`);
      expect(stderr).not.toContain("at ");
      expect(stderr).not.toContain("throw ");
    }
  });

  test("broker startup refusal propagates as CliRefusalError without a stack trace", async () => {
    const root = mkdtempSync(join(tmpdir(), "tela-broker-refusal-"));
    const previousRoot = process.env.TELA_PROFILE_ROOT;
    process.env.TELA_PROFILE_ROOT = root;
    try {
      const script = join(root, "refusal-broker.js");
      writeFileSync(script, 'process.stdout.write("refusal:Web profile gemini-1 is already active; try again when its running delegation finishes.\\n"); process.exit(1);\n');
      let caught: unknown;
      try {
        await startProfileBroker(process.execPath, script, { providerId: "gemini", profileSlot: 1 });
      } catch (error) {
        caught = error;
      }
      expect(isCliRefusalError(caught)).toBe(true);
      const lines: string[] = [];
      const unexpected: unknown[] = [];
      const code = reportCliError(caught, {
        writeStderr: text => { lines.push(text); },
        logUnexpected: error => { unexpected.push(error); },
      });
      expect(code).toBe(1);
      expect(unexpected).toEqual([]);
      expect(lines).toEqual(["Web profile gemini-1 is already active; try again when its running delegation finishes.\n"]);
    } finally {
      if (previousRoot === undefined) delete process.env.TELA_PROFILE_ROOT;
      else process.env.TELA_PROFILE_ROOT = previousRoot;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("broker startup status is read after a leading blank CRLF line", async () => {
    const root = mkdtempSync(join(tmpdir(), "tela-broker-blank-"));
    const previousRoot = process.env.TELA_PROFILE_ROOT;
    process.env.TELA_PROFILE_ROOT = root;
    try {
      const script = join(root, "blank-broker.js");
      writeFileSync(script, 'process.stdout.write("\\r\\nrefusal:profile busy\\r\\n"); process.exit(1);\n');
      await expect(startProfileBroker(process.execPath, script, { providerId: "gemini", profileSlot: 1 }))
        .rejects.toThrow("profile busy");
    } finally {
      if (previousRoot === undefined) delete process.env.TELA_PROFILE_ROOT;
      else process.env.TELA_PROFILE_ROOT = previousRoot;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
