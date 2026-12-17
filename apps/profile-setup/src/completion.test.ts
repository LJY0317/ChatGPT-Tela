import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enabledWebProviders, readWebDelegationConfig, setWebApprovalAutomation, setWebConcurrency, setWebProviderEnabled } from "@tela/web-delegation-core";
import { createSetupCompletion } from "./completion";

test("failed login proof preserves the window; retry and concurrent finish close once", async () => {
  let proven = false, probes = 0, closed = 0, notices = 0;
  const exits: number[] = [];
  const completion = createSetupCompletion({
    verify: async () => { probes++; if (!proven) throw new Error("not logged in"); },
    close: async () => { closed++; }, exit: code => exits.push(code),
    needsLogin: async () => { notices++; },
  });
  await completion.finish();
  expect([probes, closed, notices]).toEqual([1, 0, 1]);
  expect(exits).toEqual([]);
  proven = true;
  await Promise.all([completion.finish(), completion.finish()]);
  await completion.finish();
  expect([probes, closed]).toEqual([2, 1]);
  expect(exits).toEqual([0]);
});

test("cancel closes only setup state and does not claim login success", async () => {
  const actions: string[] = [];
  const completion = createSetupCompletion({ verify: async () => { actions.push("verify"); },
    close: async () => { actions.push("close"); }, exit: code => { actions.push(`exit:${code}`); },
    needsLogin: async () => {},
  });
  await completion.cancel();
  await completion.finish();
  expect(actions).toEqual(["close", "exit:2"]);
});

test("synchronous window-close reentry shares the pending cancellation", async () => {
  let closes = 0;
  const exits: number[] = [];
  let completion: ReturnType<typeof createSetupCompletion>;
  completion = createSetupCompletion({
    verify: async () => { throw new Error("cancel must not verify"); },
    close: async () => {
      closes++;
      if (closes === 1) void completion.cancel();
    },
    exit: code => exits.push(code),
    needsLogin: async () => {},
  });
  await completion.cancel();
  expect(closes).toBe(1);
  expect(exits).toEqual([2]);
});

test("activates chatgpt only after verified login while preserving explicit approval off and concurrency", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-profile-setup-activate-"));
  try {
    const configPath = join(root, "web-delegation.json");
    let proven = false;
    const exits: number[] = [];
    const completion = createSetupCompletion({
      verify: async () => { if (!proven) throw new Error("not signed in"); },
      onVerified: async () => { await setWebProviderEnabled(configPath, "chatgpt", true); },
      close: async () => {},
      exit: code => exits.push(code),
      needsLogin: async () => {},
    });
    await completion.finish();
    expect(existsSync(configPath)).toBe(false);
    expect(enabledWebProviders(readWebDelegationConfig(configPath))).toEqual([]);

    await setWebApprovalAutomation(configPath, "off");
    await setWebConcurrency(configPath, "chatgpt", 4, 1);
    const cancelled = createSetupCompletion({
      verify: async () => {},
      onVerified: async () => { await setWebProviderEnabled(configPath, "chatgpt", true); },
      close: async () => {},
      exit: code => exits.push(code),
      needsLogin: async () => {},
    });
    await cancelled.cancel();
    expect(enabledWebProviders(readWebDelegationConfig(configPath))).toEqual([]);
    expect(readWebDelegationConfig(configPath).approvalAutomation).toBe("off");

    proven = true;
    await completion.finish();
    const config = readWebDelegationConfig(configPath);
    expect(enabledWebProviders(config)).toEqual(["chatgpt"]);
    expect(config.approvalAutomation).toBe("off");
    expect(config.providers.chatgpt.profileConcurrency).toEqual({ "1": 4 });
    expect(config.providers.gemini.enabled).toBe(false);
    expect(config.providers["ai-studio"].enabled).toBe(false);
    expect(config.providers.claude.enabled).toBe(false);
    expect(exits).toEqual([2, 0]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
