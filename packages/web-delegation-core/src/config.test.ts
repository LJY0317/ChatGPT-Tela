import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_WEB_DELEGATION_CONFIG, parseWebDelegationConfig, readWebDelegationConfig, resolveWebDelegationTarget, setWebConcurrency } from "./index";

test("selects configured defaults and preserves explicit provider and mode", () => {
  expect(resolveWebDelegationTarget(DEFAULT_WEB_DELEGATION_CONFIG)).toEqual({ providerId: "chatgpt", mode: "chat" });
  expect(resolveWebDelegationTarget(DEFAULT_WEB_DELEGATION_CONFIG, { providerId: "gemini" })).toEqual({ providerId: "gemini", mode: "task" });
  const config = parseWebDelegationConfig({ defaultProvider: "gemini", providers: { gemini: { enabled: true } } });
  expect(resolveWebDelegationTarget(config)).toEqual({ providerId: "gemini", mode: "task" });
  expect(resolveWebDelegationTarget(config, { providerId: "chatgpt" })).toEqual({ providerId: "chatgpt", mode: "chat" });
  expect(resolveWebDelegationTarget(config, { providerId: "gemini" })).toEqual({ providerId: "gemini", mode: "task" });
  expect(resolveWebDelegationTarget(config, { providerId: "gemini", mode: "chat" })).toEqual({ providerId: "gemini", mode: "chat" });
  const explicitChat = parseWebDelegationConfig({ defaultProvider: "gemini", providers: { gemini: { mode: "chat" } } });
  expect(resolveWebDelegationTarget(explicitChat)).toEqual({ providerId: "gemini", mode: "chat" });
  expect(resolveWebDelegationTarget(explicitChat, { mode: "task" })).toEqual({ providerId: "gemini", mode: "task" });
});

test("never falls back when the selected provider is disabled", () => {
  const config = parseWebDelegationConfig({ defaultProvider: "gemini", providers: { gemini: { enabled: false } } });
  expect(() => resolveWebDelegationTarget(config)).toThrow("gemini is disabled");
  expect(() => resolveWebDelegationTarget(config, { providerId: "gemini" })).toThrow("gemini is disabled");
  expect(resolveWebDelegationTarget(config, { providerId: "chatgpt" })).toEqual({ providerId: "chatgpt", mode: "chat" });
});

test("rejects invalid policy values and unknown fields", () => {
  for (const invalid of [null, [], { defaultProvider: "auto" }, { providers: { other: {} } },
    { providers: { gemini: { enabled: "false" } } }, { providers: { chatgpt: { mode: null } } },
    { fallbackProvider: "chatgpt" }, { fallback: { mode: "full-access" } },
    { fallback: { mode: "auto", providers: ["unknown"] } },
    { fallback: { mode: "auto", providers: ["gemini", "gemini"] } },
    { fallback: { providers: "gemini" } }]) {
    expect(() => parseWebDelegationConfig(invalid)).toThrow();
  }
});

test("AI Studio defaults to Playground and rejects incompatible modes", () => {
  const config = parseWebDelegationConfig({ defaultProvider: "ai-studio" });
  expect(resolveWebDelegationTarget(config)).toEqual({ providerId: "ai-studio", mode: "playground" });
  expect(resolveWebDelegationTarget(DEFAULT_WEB_DELEGATION_CONFIG, { providerId: "ai-studio" })).toEqual({ providerId: "ai-studio", mode: "playground" });
  expect(() => resolveWebDelegationTarget(config, { mode: "task" })).toThrow("does not support");
  expect(() => resolveWebDelegationTarget(config, { providerId: "gemini", mode: "playground" })).toThrow("does not support");
  expect(() => parseWebDelegationConfig({ providers: { "ai-studio": { mode: "chat" } } })).toThrow("does not support");
  const disabled = parseWebDelegationConfig({ providers: { "ai-studio": { enabled: false } } });
  expect(() => resolveWebDelegationTarget(disabled, { providerId: "ai-studio" })).toThrow("ai-studio is disabled");
});

test("Claude defaults to Chat and rejects non-Chat modes", () => {
  const config = parseWebDelegationConfig({ defaultProvider: "claude" });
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
    writeFileSync(path, JSON.stringify({ defaultProvider: "gemini" }));
    expect(readWebDelegationConfig(path).defaultProvider).toBe("gemini");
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

test("web approval automation requires explicit persistent opt-in", () => {
  expect(DEFAULT_WEB_DELEGATION_CONFIG.approvalAutomation).toBe("off");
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

test("setting provider concurrency does not persist omitted defaults", () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-config-"));
  try {
    const path = join(root, "web-delegation.json");
    writeFileSync(path, JSON.stringify({ providers: { gemini: { mode: "chat" } } }));
    const next = setWebConcurrency(path, "chatgpt", 3);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      providers: { gemini: { mode: "chat" }, chatgpt: { concurrency: 3 } },
    });
    expect(next).toEqual(readWebDelegationConfig(path));
    expect(next.conversationPolicy).toEqual({ idleDays: 2, cleanup: "auto" });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("setting provider and profile concurrency preserves explicitly stored values", () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-config-"));
  try {
    const path = join(root, "web-delegation.json");
    const original = {
      defaultProvider: "gemini",
      approvalAutomation: "full_access",
      conversationPolicy: { idleDays: 30, cleanup: "manual" },
      providers: {
        chatgpt: { enabled: false, mode: "chat", conversationKind: "temporary", contextBudgetBytes: 1234, concurrency: 2, profileConcurrency: { "1": 1, "2": 5 } },
        gemini: { enabled: true, mode: "task" },
      },
      fallback: { providers: ["claude"] },
    };
    writeFileSync(path, JSON.stringify(original));
    const next = setWebConcurrency(path, "chatgpt", 4);
    original.providers.chatgpt.concurrency = 4;
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(original);
    expect(next.conversationPolicy).toEqual({ idleDays: 2, cleanup: "manual" });
    const profileNext = setWebConcurrency(path, "chatgpt", 3, 1);
    original.providers.chatgpt.profileConcurrency["1"] = 3;
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(original);
    expect(profileNext).toEqual(readWebDelegationConfig(path));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("setting a profile concurrency adds only the requested slot to a partial config", () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-config-"));
  try {
    const path = join(root, "web-delegation.json");
    writeFileSync(path, JSON.stringify({ conversationPolicy: { idleDays: 15 }, providers: { gemini: { mode: "chat" } } }));
    const next = setWebConcurrency(path, "gemini", 3, 2);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      conversationPolicy: { idleDays: 15 }, providers: { gemini: { mode: "chat", profileConcurrency: { "2": 3 } } },
    });
    expect(next).toEqual(readWebDelegationConfig(path));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("setting concurrency creates a minimal config when the file is missing", () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-config-"));
  try {
    const path = join(root, "provider", "web-delegation.json");
    const profilePath = join(root, "profile", "web-delegation.json");
    expect(setWebConcurrency(path, "claude", 4)).toEqual(readWebDelegationConfig(path));
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ providers: { claude: { concurrency: 4 } } });
    expect(setWebConcurrency(profilePath, "ai-studio", 1, 99)).toEqual(readWebDelegationConfig(profilePath));
    expect(JSON.parse(readFileSync(profilePath, "utf8"))).toEqual({ providers: { "ai-studio": { profileConcurrency: { "99": 1 } } } });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("setting concurrency refuses invalid original or resulting config without overwriting it", () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-config-"));
  try {
    const path = join(root, "web-delegation.json");
    for (const raw of ["{", "null", "[]", '{"providers":{"chatgpt":{"concurrency":0}}}', '{"unknown":true}']) {
      writeFileSync(path, raw);
      expect(() => setWebConcurrency(path, "chatgpt", 3)).toThrow();
      expect(readFileSync(path, "utf8")).toBe(raw);
    }
    const raw = '{"providers":{"chatgpt":{"concurrency":2}}}';
    writeFileSync(path, raw);
    expect(() => setWebConcurrency(path, "chatgpt", 3, 0)).toThrow("profileConcurrency");
    expect(() => setWebConcurrency(path, "chatgpt", 6)).toThrow("Web concurrency");
    expect(readFileSync(path, "utf8")).toBe(raw);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
