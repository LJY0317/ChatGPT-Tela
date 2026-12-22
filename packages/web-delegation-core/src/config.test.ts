import { expect, test } from "bun:test";
import { chmodSync, closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_WEB_DELEGATION_CONFIG, activateWebProfileOnVerifiedSignIn, configuredWebProfileSlots, enabledWebProviders,
  isWebProfileEnabled, parseWebDelegationConfig, readWebDelegationConfig, resolveWebDelegationProfileSlot,
  resolveWebDelegationTarget, resolveWebProfileAlias, setWebApprovalAutomation, setWebConcurrency,
  setWebProfileAlias, setWebProfileEnabled, setWebProviderEnabled, webConcurrency, webProfileAlias, webProfileEffectiveState,
} from "./index";

test("fresh install starts with all providers disabled and resolves 0, 1, or multiple enabled providers unambiguously", () => {
  expect(enabledWebProviders(DEFAULT_WEB_DELEGATION_CONFIG)).toEqual([]);
  expect(() => resolveWebDelegationTarget(DEFAULT_WEB_DELEGATION_CONFIG)).toThrow("tela web connect --provider <chatgpt|gemini|ai-studio|claude>");
  expect(() => resolveWebDelegationTarget(DEFAULT_WEB_DELEGATION_CONFIG, { providerId: "chatgpt" })).toThrow("tela web connect --provider chatgpt");
  expect(() => resolveWebDelegationTarget(DEFAULT_WEB_DELEGATION_CONFIG, { providerId: "gemini" })).toThrow("tela web connect --provider gemini");
  expect(() => resolveWebDelegationTarget(DEFAULT_WEB_DELEGATION_CONFIG, { providerId: "claude" })).toThrow("tela web connect --provider claude");

  const singleGemini = parseWebDelegationConfig({ providers: { gemini: { enabled: true } } });
  expect(enabledWebProviders(singleGemini)).toEqual(["gemini"]);
  expect(resolveWebDelegationTarget(singleGemini)).toEqual({ providerId: "gemini", mode: "task" });
  expect(resolveWebDelegationTarget(singleGemini, { mode: "chat" })).toEqual({ providerId: "gemini", mode: "chat" });
  expect(() => resolveWebDelegationTarget(singleGemini, { providerId: "chatgpt" })).toThrow("chatgpt is disabled");

  const explicitChat = parseWebDelegationConfig({ providers: { gemini: { enabled: true, mode: "chat" } } });
  expect(resolveWebDelegationTarget(explicitChat)).toEqual({ providerId: "gemini", mode: "chat" });
  expect(resolveWebDelegationTarget(explicitChat, { mode: "task" })).toEqual({ providerId: "gemini", mode: "task" });

  const multiple = parseWebDelegationConfig({ providers: { chatgpt: { enabled: true }, gemini: { enabled: true } } });
  expect(enabledWebProviders(multiple)).toEqual(["chatgpt", "gemini"]);
  expect(() => resolveWebDelegationTarget(multiple)).toThrow("Multiple Web delegation providers are enabled (chatgpt, gemini)");
  expect(resolveWebDelegationTarget(multiple, { providerId: "chatgpt" })).toEqual({ providerId: "chatgpt", mode: "chat" });
  expect(resolveWebDelegationTarget(multiple, { providerId: "gemini" })).toEqual({ providerId: "gemini", mode: "task" });
  expect(resolveWebDelegationTarget(multiple, { providerId: "gemini", mode: "chat" })).toEqual({ providerId: "gemini", mode: "chat" });
});

test("never falls back when the selected provider is disabled", () => {
  const config = parseWebDelegationConfig({ providers: { chatgpt: { enabled: true }, gemini: { enabled: false } } });
  expect(() => resolveWebDelegationTarget(config, { providerId: "gemini" })).toThrow("gemini is disabled");
  expect(resolveWebDelegationTarget(config)).toEqual({ providerId: "chatgpt", mode: "chat" });
  expect(resolveWebDelegationTarget(config, { providerId: "chatgpt" })).toEqual({ providerId: "chatgpt", mode: "chat" });
});

test("rejects invalid policy values and unknown fields", () => {
  for (const invalid of [null, [], { providers: { other: {} } },
    { providers: { gemini: { enabled: "false" } } }, { providers: { chatgpt: { mode: null } } },
    { fallbackProvider: "chatgpt" }, { fallback: { mode: "full-access" } },
    { fallback: { mode: "auto", providers: ["unknown"] } },
    { fallback: { mode: "auto", providers: ["gemini", "gemini"] } },
    { fallback: { providers: "gemini" } }]) {
    expect(() => parseWebDelegationConfig(invalid)).toThrow();
  }
});

test("upgrades ignore an obsolete defaultProvider key while preserving explicit settings and dropping it on write", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-config-upgrade-"));
  try {
    const path = join(root, "web-delegation.json");
    writeFileSync(path, JSON.stringify({
      defaultProvider: "chatgpt",
      approvalAutomation: "off",
      providers: { chatgpt: { enabled: true, mode: "chat", concurrency: 3 }, gemini: { enabled: true, mode: "task" } },
    }));
    const loaded = readWebDelegationConfig(path);
    expect("defaultProvider" in loaded).toBe(false);
    expect(loaded.approvalAutomation).toBe("off");
    expect(webConcurrency(loaded, "chatgpt")).toBe(3);
    expect(() => resolveWebDelegationTarget(loaded)).toThrow("Multiple Web delegation providers are enabled (chatgpt, gemini)");
    const onlyGemini = parseWebDelegationConfig({ defaultProvider: "chatgpt", providers: { gemini: { enabled: true } } });
    expect(resolveWebDelegationTarget(onlyGemini)).toEqual({ providerId: "gemini", mode: "task" });
    const afterUpdate = await setWebConcurrency(path, "gemini", 4, 2);
    expect(afterUpdate.approvalAutomation).toBe("off");
    expect(webConcurrency(afterUpdate, "chatgpt")).toBe(3);
    expect(webConcurrency(afterUpdate, "gemini", 2)).toBe(4);
    expect(JSON.parse(readFileSync(path, "utf8")).defaultProvider).toBeUndefined();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("AI Studio defaults to Playground and rejects incompatible modes", () => {
  const config = parseWebDelegationConfig({ providers: { "ai-studio": { enabled: true }, gemini: { enabled: true } } });
  expect(resolveWebDelegationTarget(config, { providerId: "ai-studio" })).toEqual({ providerId: "ai-studio", mode: "playground" });
  const single = parseWebDelegationConfig({ providers: { "ai-studio": { enabled: true } } });
  expect(resolveWebDelegationTarget(single)).toEqual({ providerId: "ai-studio", mode: "playground" });
  expect(() => resolveWebDelegationTarget(single, { mode: "task" })).toThrow("does not support");
  expect(() => resolveWebDelegationTarget(config, { providerId: "gemini", mode: "playground" })).toThrow("does not support");
  expect(() => parseWebDelegationConfig({ providers: { "ai-studio": { mode: "chat" } } })).toThrow("does not support");
  const disabled = parseWebDelegationConfig({ providers: { "ai-studio": { enabled: false } } });
  expect(() => resolveWebDelegationTarget(disabled, { providerId: "ai-studio" })).toThrow("ai-studio is disabled");
});

test("Claude defaults to Chat and rejects non-Chat modes", () => {
  const config = parseWebDelegationConfig({ providers: { claude: { enabled: true } } });
  expect(resolveWebDelegationTarget(config)).toEqual({ providerId: "claude", mode: "chat" });
  expect(() => resolveWebDelegationTarget(config, { mode: "task" })).toThrow("does not support");
  expect(() => parseWebDelegationConfig({ providers: { claude: { mode: "playground" } } })).toThrow("does not support");
  const disabled = parseWebDelegationConfig({ providers: { claude: { enabled: false } } });
  expect(() => resolveWebDelegationTarget(disabled, { providerId: "claude" })).toThrow("claude is disabled");
});

test("loads local JSON and only defaults on a missing config file", () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-config-"));
  try {
    const path = join(root, "web-delegation.json");
    expect(readWebDelegationConfig(path)).toEqual(DEFAULT_WEB_DELEGATION_CONFIG);
    writeFileSync(path, JSON.stringify({ providers: { gemini: { enabled: true } } }));
    expect(enabledWebProviders(readWebDelegationConfig(path))).toEqual(["gemini"]);
    writeFileSync(path, "{");
    expect(() => readWebDelegationConfig(path)).toThrow();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("quota fallback defaults to ask-first and validates its independent provider allowlist", () => {
  expect(DEFAULT_WEB_DELEGATION_CONFIG.fallback).toEqual({ mode: "ask-first", providers: [] });
  expect(parseWebDelegationConfig({ fallback: { mode: "auto", providers: ["gemini", "ai-studio"] } }).fallback)
    .toEqual({ mode: "auto", providers: ["gemini", "ai-studio"] });
  expect(parseWebDelegationConfig({ fallback: { providers: ["chatgpt"] } }).fallback)
    .toEqual({ mode: "ask-first", providers: ["chatgpt"] });
});

test("web approval automation defaults to full_access on fresh install while preserving explicit off", () => {
  expect(DEFAULT_WEB_DELEGATION_CONFIG.approvalAutomation).toBe("full_access");
  expect(parseWebDelegationConfig({ approvalAutomation: "full_access" }).approvalAutomation).toBe("full_access");
  expect(parseWebDelegationConfig({ approvalAutomation: "off" }).approvalAutomation).toBe("off");
  for (const approvalAutomation of [true, null, "always"]) {
    expect(() => parseWebDelegationConfig({ approvalAutomation })).toThrow("approvalAutomation");
  }
});

test("conversation lifecycle defaults and explicit configuration are validated", () => {
  const config = parseWebDelegationConfig({});
  expect(config.conversationPolicy).toEqual({ idleDays: 2, cleanup: "auto" });
  expect(parseWebDelegationConfig({ conversationPolicy: { idleDays: 30 } }).conversationPolicy).toEqual({ idleDays: 2, cleanup: "auto" });
  expect(parseWebDelegationConfig({ conversationPolicy: { idleDays: 15, cleanup: "manual" } }).conversationPolicy).toEqual({ idleDays: 15, cleanup: "manual" });
  expect(parseWebDelegationConfig({ conversationPolicy: { idleDays: 1, cleanup: "auto" } }).conversationPolicy).toEqual({ idleDays: 1, cleanup: "auto" });
  expect(config.providers.chatgpt.conversationKind).toBe("saved");
  expect(parseWebDelegationConfig({ conversationPolicy: { idleDays: 15 }, providers: { chatgpt: { conversationKind: "temporary" } } }).providers.chatgpt.conversationKind).toBe("temporary");
  expect(() => parseWebDelegationConfig({ conversationPolicy: { idleDays: null } })).toThrow();
  expect(() => parseWebDelegationConfig({ conversationPolicy: { cleanup: "automatic" } })).toThrow();
  expect(parseWebDelegationConfig({ providers: { claude: { contextBudgetBytes: 1234 } } }).providers.claude.contextBudgetBytes).toBe(1234);
  expect(parseWebDelegationConfig({}).providers.chatgpt.contextBudgetBytes).toBeUndefined();
  for (const contextBudgetBytes of [0, -1, 0.5, null, "1234"]) {
    expect(() => parseWebDelegationConfig({ providers: { chatgpt: { contextBudgetBytes } } })).toThrow("contextBudgetBytes");
  }
});

test("legacy serialized default idleDays migrates on read without modifying the file or overriding manual cleanup", () => {
  const root = mkdtempSync(join(tmpdir(), "tela-policy-migration-"));
  try {
    const path = join(root, "web-delegation.json");
    const raw = JSON.stringify({ conversationPolicy: { idleDays: 30, cleanup: "manual" } });
    writeFileSync(path, raw);
    expect(readWebDelegationConfig(path).conversationPolicy).toEqual({ idleDays: 2, cleanup: "manual" });
    expect(readFileSync(path, "utf8")).toBe(raw);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("setting provider concurrency does not persist omitted defaults", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-config-"));
  try {
    const path = join(root, "web-delegation.json");
    writeFileSync(path, JSON.stringify({ providers: { gemini: { mode: "chat" } } }));
    const next = await setWebConcurrency(path, "chatgpt", 3);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      providers: { gemini: { mode: "chat" }, chatgpt: { concurrency: 3 } },
    });
    expect(next).toEqual(readWebDelegationConfig(path));
    expect(next.conversationPolicy).toEqual({ idleDays: 2, cleanup: "auto" });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("setting provider and profile concurrency preserves explicitly stored values", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-config-"));
  try {
    const path = join(root, "web-delegation.json");
    const original = {
      approvalAutomation: "full_access",
      conversationPolicy: { idleDays: 30, cleanup: "manual" },
      providers: {
        chatgpt: { enabled: false, mode: "chat", conversationKind: "temporary", contextBudgetBytes: 1234, concurrency: 2, profileConcurrency: { "1": 1, "2": 5 } },
        gemini: { enabled: true, mode: "task" },
      },
      fallback: { providers: ["claude"] },
    };
    writeFileSync(path, JSON.stringify(original));
    const next = await setWebConcurrency(path, "chatgpt", 4);
    original.providers.chatgpt.concurrency = 4;
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(original);
    expect(next.conversationPolicy).toEqual({ idleDays: 2, cleanup: "manual" });
    const profileNext = await setWebConcurrency(path, "chatgpt", 3, 1);
    original.providers.chatgpt.profileConcurrency["1"] = 3;
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(original);
    expect(profileNext).toEqual(readWebDelegationConfig(path));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("setting a profile concurrency adds only the requested slot to a partial config", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-config-"));
  try {
    const path = join(root, "web-delegation.json");
    writeFileSync(path, JSON.stringify({ conversationPolicy: { idleDays: 15 }, providers: { gemini: { mode: "chat" } } }));
    const next = await setWebConcurrency(path, "gemini", 3, 2);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      conversationPolicy: { idleDays: 15 }, providers: { gemini: { mode: "chat", profileConcurrency: { "2": 3 } } },
    });
    expect(next).toEqual(readWebDelegationConfig(path));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("setting concurrency creates a minimal config when the file is missing", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-config-"));
  try {
    const path = join(root, "provider", "web-delegation.json");
    const profilePath = join(root, "profile", "web-delegation.json");
    expect(await setWebConcurrency(path, "claude", 4)).toEqual(readWebDelegationConfig(path));
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ providers: { claude: { concurrency: 4 } } });
    expect(await setWebConcurrency(profilePath, "ai-studio", 1, 99)).toEqual(readWebDelegationConfig(profilePath));
    expect(JSON.parse(readFileSync(profilePath, "utf8"))).toEqual({ providers: { "ai-studio": { profileConcurrency: { "99": 1 } } } });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("setting concurrency refuses invalid original or resulting config without overwriting it", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-config-"));
  try {
    const path = join(root, "web-delegation.json");
    for (const raw of ["{", "null", "[]", '{"providers":{"chatgpt":{"concurrency":0}}}', '{"unknown":true}']) {
      writeFileSync(path, raw);
      await expect(setWebConcurrency(path, "chatgpt", 3)).rejects.toThrow();
      expect(readFileSync(path, "utf8")).toBe(raw);
    }
    const raw = '{"providers":{"chatgpt":{"concurrency":2}}}';
    writeFileSync(path, raw);
    await expect(setWebConcurrency(path, "chatgpt", 3, 0)).rejects.toThrow("profileConcurrency");
    await expect(setWebConcurrency(path, "chatgpt", 6)).rejects.toThrow("Web concurrency");
    expect(readFileSync(path, "utf8")).toBe(raw);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("provider enable/disable and approval updates preserve explicit off, other providers, and concurrency limits", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-onboarding-config-"));
  try {
    const path = join(root, "web-delegation.json");
    expect(webConcurrency(readWebDelegationConfig(path), "chatgpt", 1)).toBe(2);
    await setWebApprovalAutomation(path, "off");
    await setWebConcurrency(path, "chatgpt", 4, 1);
    await setWebConcurrency(path, "gemini", 3);
    const enabledChatgpt = await setWebProviderEnabled(path, "chatgpt", true);
    expect(enabledChatgpt.approvalAutomation).toBe("off");
    expect(enabledWebProviders(enabledChatgpt)).toEqual(["chatgpt"]);
    expect(webConcurrency(enabledChatgpt, "chatgpt", 1)).toBe(4);
    expect(webConcurrency(enabledChatgpt, "gemini", 1)).toBe(3);

    const enabledGemini = await setWebProviderEnabled(path, "gemini", true);
    expect(enabledGemini.approvalAutomation).toBe("off");
    expect(enabledWebProviders(enabledGemini)).toEqual(["chatgpt", "gemini"]);

    const disabledChatgpt = await setWebProviderEnabled(path, "chatgpt", false);
    expect(disabledChatgpt.approvalAutomation).toBe("off");
    expect(enabledWebProviders(disabledChatgpt)).toEqual(["gemini"]);
    expect(webConcurrency(disabledChatgpt, "chatgpt", 1)).toBe(4);

    const reEnabledApproval = await setWebApprovalAutomation(path, "full_access");
    expect(reEnabledApproval.approvalAutomation).toBe("full_access");
    expect(enabledWebProviders(reEnabledApproval)).toEqual(["gemini"]);
    expect(webConcurrency(reEnabledApproval, "chatgpt", 1)).toBe(4);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("concurrent cross-process config writers never lose explicit approval off, provider activation, or concurrency", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-config-concurrent-"));
  const configModule = fileURLToPath(new URL("./config.ts", import.meta.url));
  try {
    for (let round = 0; round < 3; round++) {
      const path = join(root, `round-${round}`, "web-delegation.json");
      const ops = [
        `await m.setWebApprovalAutomation(${JSON.stringify(path)}, "off")`,
        `await m.setWebProviderEnabled(${JSON.stringify(path)}, "chatgpt", true)`,
        `await m.setWebProviderEnabled(${JSON.stringify(path)}, "gemini", true)`,
        `await m.setWebProviderEnabled(${JSON.stringify(path)}, "claude", true)`,
        `await m.setWebConcurrency(${JSON.stringify(path)}, "chatgpt", 4, 1)`,
        `await m.setWebConcurrency(${JSON.stringify(path)}, "gemini", 3)`,
      ];
      const children = ops.map(op => Bun.spawn(
        [process.execPath, "-e", `import * as m from ${JSON.stringify(configModule)}; ${op};`],
        { stdout: "pipe", stderr: "pipe" },
      ));
      const outcomes = await Promise.all(children.map(async child => ({
        code: await child.exited,
        err: await new Response(child.stderr).text(),
      })));
      expect(outcomes.every(outcome => outcome.code === 0)).toBe(true);
      const finalConfig = readWebDelegationConfig(path);
      expect(finalConfig.approvalAutomation).toBe("off");
      expect(enabledWebProviders(finalConfig)).toEqual(["chatgpt", "gemini", "claude"]);
      expect(webConcurrency(finalConfig, "chatgpt", 1)).toBe(4);
      expect(webConcurrency(finalConfig, "gemini", 1)).toBe(3);
      expect(readdirSync(join(root, `round-${round}`)).sort()).toEqual(["web-delegation.json", "web-delegation.json.lock.sqlite"]);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("OS-backed config lock never steals a slow live holder, recovers immediately after holder crash, and preserves existing web-delegation.json on OS failures", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-config-failure-"));
  try {
    const path = join(root, "web-delegation.json");
    const lockPath = `${path}.lock.sqlite`;
    const original = JSON.stringify({ approvalAutomation: "off", providers: { chatgpt: { enabled: true } } }, null, 2) + "\n";
    writeFileSync(path, original);

    // A slow live holder is never stolen even if the lock file has an old mtime.
    closeSync(openSync(lockPath, "wx", 0o600));
    const staleTime = new Date(Date.now() - 300_000);
    utimesSync(lockPath, staleTime, staleTime);
    const holder = Bun.spawn([process.execPath, "-e", `
      import { DatabaseSync } from "node:sqlite";
      const db = new DatabaseSync(${JSON.stringify(lockPath)});
      db.exec("PRAGMA busy_timeout=0");
      db.exec("BEGIN IMMEDIATE");
      console.log("LOCKED");
      setInterval(() => { db.exec("SELECT 1"); }, 10_000);
    `], { stdout: "pipe", stderr: "pipe" });
    const reader = holder.stdout.getReader();
    const firstChunk = await reader.read();
    expect(new TextDecoder().decode(firstChunk.value)).toContain("LOCKED");
    reader.releaseLock();

    await expect(setWebProviderEnabled(path, "gemini", true, { lockTimeoutMs: 80 }))
      .rejects.toThrow("timed out waiting for Tela web delegation config lock");
    expect(readFileSync(path, "utf8")).toBe(original);

    // Killing the holder lets the OS release the lock immediately; the next writer succeeds with no mtime wait.
    holder.kill("SIGKILL");
    await holder.exited;
    await setWebProviderEnabled(path, "gemini", true, { lockTimeoutMs: 500 });
    expect(enabledWebProviders(readWebDelegationConfig(path))).toEqual(["chatgpt", "gemini"]);

    // Verify in-process SQLite lock also blocks another writer cleanly until released.
    const inProcessDb = new DatabaseSync(lockPath);
    inProcessDb.exec("PRAGMA busy_timeout=0");
    inProcessDb.exec("BEGIN IMMEDIATE");
    try {
      const blocked = Bun.spawn([process.execPath, "-e", `
        import { setWebProviderEnabled } from ${JSON.stringify(fileURLToPath(new URL("./config.ts", import.meta.url)))};
        await setWebProviderEnabled(${JSON.stringify(path)}, "claude", true, { lockTimeoutMs: 80 });
      `], { stdout: "pipe", stderr: "pipe" });
      const [code, err] = await Promise.all([blocked.exited, new Response(blocked.stderr).text()]);
      expect(code).not.toBe(0);
      expect(err).toContain("timed out waiting for Tela web delegation config lock");
    } finally {
      inProcessDb.exec("ROLLBACK");
      inProcessDb.close();
    }
    expect(enabledWebProviders(readWebDelegationConfig(path))).toEqual(["chatgpt", "gemini"]);

    // Simulated OS replacement failure (e.g. Windows EPERM/EBUSY or POSIX EACCES) preserves existing file and cleans up temporary file.
    const beforeFailure = readFileSync(path, "utf8");
    await expect(setWebApprovalAutomation(path, "full_access", {
      replaceFile: () => { const err = new Error("EPERM: operation not permitted") as NodeJS.ErrnoException; err.code = "EPERM"; throw err; },
    })).rejects.toThrow("EPERM");
    expect(readFileSync(path, "utf8")).toBe(beforeFailure);
    expect(readdirSync(root).sort()).toEqual(["web-delegation.json", "web-delegation.json.lock.sqlite"]);

    // Symlink config target or symlink lock target is refused without touching the target.
    const linkPath = join(root, "link-config.json");
    symlinkSync(path, linkPath);
    await expect(setWebProviderEnabled(linkPath, "claude", true)).rejects.toThrow("regular non-symlink file");
    const linkLockDir = join(root, "link-lock");
    mkdirSync(linkLockDir, { mode: 0o700 });
    const linkLockConfig = join(linkLockDir, "web-delegation.json");
    writeFileSync(linkLockConfig, original);
    symlinkSync(lockPath, `${linkLockConfig}.lock.sqlite`);
    await expect(setWebProviderEnabled(linkLockConfig, "claude", true)).rejects.toThrow("regular non-symlink file");
    expect(readFileSync(linkLockConfig, "utf8")).toBe(original);
    expect(readFileSync(path, "utf8")).toBe(beforeFailure);
    if (process.platform !== "win32") {
      const roDir = join(root, "readonly");
      mkdirSync(roDir, { mode: 0o700 });
      const roPath = join(roDir, "web-delegation.json");
      writeFileSync(roPath, original);
      chmodSync(roDir, 0o500);
      try {
        await expect(setWebProviderEnabled(roPath, "gemini", true)).rejects.toThrow();
        expect(readFileSync(roPath, "utf8")).toBe(original);
      } finally { chmodSync(roDir, 0o700); }
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("per-profile map validates slots, aliases, effective state, and slot selection across providers", () => {
  const config = parseWebDelegationConfig({
    providers: {
      chatgpt: {
        enabled: true,
        profiles: {
          "1": { alias: "Personal" },
          "2": { enabled: false, alias: "Work" },
          "3": { enabled: true },
        },
      },
      gemini: {
        enabled: false,
        profiles: {
          "1": { alias: "Work" },
        },
      },
      claude: {
        enabled: true,
        profiles: {
          "2": { alias: "Research" },
        },
      },
    },
  });

  expect(webProfileEffectiveState(config, "chatgpt", 1)).toBe("enabled");
  expect(webProfileEffectiveState(config, "chatgpt", 2)).toBe("disabled_by_profile");
  expect(webProfileEffectiveState(config, "chatgpt", 3)).toBe("enabled");
  expect(webProfileEffectiveState(config, "gemini", 1)).toBe("disabled_by_provider");
  expect(isWebProfileEnabled(config, "chatgpt", 1)).toBe(true);
  expect(isWebProfileEnabled(config, "chatgpt", 2)).toBe(false);
  expect(isWebProfileEnabled(config, "gemini", 1)).toBe(false);
  expect(webProfileAlias(config, "chatgpt", 2)).toBe("Work");
  expect(configuredWebProfileSlots(config, "chatgpt")).toEqual([1, 2, 3]);

  // Alias lookup is case-insensitive, unambiguous across providers when unique, and rejects ambiguity.
  expect(resolveWebProfileAlias(config, "research")).toEqual({ providerId: "claude", profileSlot: 2, alias: "Research" });
  expect(resolveWebProfileAlias(config, "personal")).toEqual({ providerId: "chatgpt", profileSlot: 1, alias: "Personal" });
  expect(() => resolveWebProfileAlias(config, "work")).toThrow("matches multiple providers");
  expect(resolveWebProfileAlias(config, "work", "chatgpt")).toEqual({ providerId: "chatgpt", profileSlot: 2, alias: "Work" });
  expect(resolveWebProfileAlias(config, "work", "gemini")).toEqual({ providerId: "gemini", profileSlot: 1, alias: "Work" });
  expect(() => resolveWebProfileAlias(config, "missing", "chatgpt")).toThrow("Unknown profile alias");

  // Target check enforces per-profile enabled without falling back to another slot.
  expect(resolveWebDelegationTarget(config, { providerId: "chatgpt", profileSlot: 1 })).toEqual({ providerId: "chatgpt", mode: "chat" });
  expect(() => resolveWebDelegationTarget(config, { providerId: "chatgpt", profileSlot: 2 })).toThrow('chatgpt slot 2 ("Work") is disabled');

  // Omitted slot selection: single eligible default selects it; multiple eligible preserves slot 1;
  // multiple eligible without slot 1 refuses clearly; zero eligible refuses clearly.
  expect(resolveWebDelegationProfileSlot(config, "chatgpt", { presentSlots: [1, 2] })).toBe(1);
  expect(resolveWebDelegationProfileSlot(config, "chatgpt", { presentSlots: [1, 2, 3] })).toBe(1);
  expect(resolveWebDelegationProfileSlot(config, "chatgpt", { presentSlots: [2, 3] })).toBe(3);
  expect(() => resolveWebDelegationProfileSlot(config, "chatgpt", { presentSlots: [2] })).toThrow("All available chatgpt profiles are disabled");
  expect(() => resolveWebDelegationProfileSlot(config, "chatgpt", { explicitSlot: 2 })).toThrow("is disabled");

  const slot1Off = parseWebDelegationConfig({
    providers: { chatgpt: { enabled: true, profiles: { "1": { enabled: false } } } },
  });
  expect(resolveWebDelegationProfileSlot(slot1Off, "chatgpt", { presentSlots: [1, 2] })).toBe(2);
  expect(() => resolveWebDelegationProfileSlot(slot1Off, "chatgpt", { presentSlots: [1, 2, 3] })).toThrow("Multiple chatgpt profiles are enabled");

  // Validation rejects invalid profile slots, duplicate aliases within a provider, and invalid alias strings.
  for (const invalid of [
    { providers: { chatgpt: { profiles: { "0": { enabled: false } } } } },
    { providers: { chatgpt: { profiles: { "100": { enabled: false } } } } },
    { providers: { chatgpt: { profiles: { "1": { enabled: "no" } } } } },
    { providers: { chatgpt: { profiles: { "1": { alias: "" } } } } },
    { providers: { chatgpt: { profiles: { "1": { alias: "2" } } } } },
    { providers: { chatgpt: { profiles: { "1": { alias: "-bad" } } } } },
    { providers: { chatgpt: { profiles: { "1": { alias: "a\nb" } } } } },
    { providers: { chatgpt: { profiles: { "1": { alias: "a".repeat(65) } } } } },
    { providers: { chatgpt: { profiles: { "1": { alias: "Work" }, "2": { alias: "work" } } } } },
  ]) {
    expect(() => parseWebDelegationConfig(invalid)).toThrow();
  }
});

test("per-profile enable, alias, and verified sign-in mutations preserve sibling profiles, concurrency, and approval settings", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-profile-mutations-"));
  try {
    const path = join(root, "web-delegation.json");
    await setWebApprovalAutomation(path, "off");
    await setWebConcurrency(path, "chatgpt", 4, 2);
    await setWebProviderEnabled(path, "chatgpt", true);
    await setWebProfileEnabled(path, "chatgpt", 2, false);
    await setWebProfileAlias(path, "chatgpt", 2, "Work");

    const afterDisable = readWebDelegationConfig(path);
    expect(afterDisable.approvalAutomation).toBe("off");
    expect(afterDisable.providers.chatgpt.enabled).toBe(true);
    expect(webConcurrency(afterDisable, "chatgpt", 2)).toBe(4);
    expect(isWebProfileEnabled(afterDisable, "chatgpt", 1)).toBe(true);
    expect(isWebProfileEnabled(afterDisable, "chatgpt", 2)).toBe(false);
    expect(webProfileAlias(afterDisable, "chatgpt", 2)).toBe("Work");

    // Verified sign-in on slot 1 keeps slot 2 disabled and preserves its alias.
    const afterSlot1SignIn = await activateWebProfileOnVerifiedSignIn(path, "chatgpt", 1);
    expect(isWebProfileEnabled(afterSlot1SignIn, "chatgpt", 1)).toBe(true);
    expect(isWebProfileEnabled(afterSlot1SignIn, "chatgpt", 2)).toBe(false);
    expect(webProfileAlias(afterSlot1SignIn, "chatgpt", 2)).toBe("Work");

    // Verified sign-in on slot 2 re-enables slot 2 while preserving its alias and concurrency.
    const afterSlot2SignIn = await activateWebProfileOnVerifiedSignIn(path, "chatgpt", 2);
    expect(isWebProfileEnabled(afterSlot2SignIn, "chatgpt", 2)).toBe(true);
    expect(webProfileAlias(afterSlot2SignIn, "chatgpt", 2)).toBe("Work");
    expect(webConcurrency(afterSlot2SignIn, "chatgpt", 2)).toBe(4);

    // Duplicate alias is rejected without modifying the file; clearing removes the alias cleanly.
    await expect(setWebProfileAlias(path, "chatgpt", 1, "work")).rejects.toThrow("Duplicate profile alias");
    const cleared = await setWebProfileAlias(path, "chatgpt", 2, undefined);
    expect(webProfileAlias(cleared, "chatgpt", 2)).toBeUndefined();
    expect(isWebProfileEnabled(cleared, "chatgpt", 2)).toBe(true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
