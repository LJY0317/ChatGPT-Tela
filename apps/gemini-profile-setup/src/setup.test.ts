import { expect, test } from "bun:test";
import {
  createGeminiSetupCompletion,
  createGeminiSetupWindowCloseHandler,
  parseGeminiProfileSetupArguments,
} from "./setup";

test("parses the Gemini provider and profile slot with or without a command separator", () => {
  expect(parseGeminiProfileSetupArguments([])).toEqual({ provider: "gemini", slot: 1 });
  expect(parseGeminiProfileSetupArguments(["--", "--provider", "gemini", "--slot", "2"]))
    .toEqual({ provider: "gemini", slot: 2 });
  expect(parseGeminiProfileSetupArguments(["--provider", "ai-studio", "--slot", "3"]))
    .toEqual({ provider: "ai-studio", slot: 3 });
  expect(parseGeminiProfileSetupArguments(["--provider", "claude", "--slot", "4"]))
    .toEqual({ provider: "claude", slot: 4 });
  expect(() => parseGeminiProfileSetupArguments(["--provider", "chatgpt"]))
    .toThrow("only supports --provider gemini");
  expect(() => parseGeminiProfileSetupArguments(["--slot", "0"]))
    .toThrow("--slot must be an integer from 1 to 99");
});

test("keeps the login window open until Google login is detected", async () => {
  let loginStatus: "signed_in" | "signed_out" = "signed_out";
  let saves = 0, closes = 0, notices = 0;
  const exits: number[] = [];
  const completion = createGeminiSetupCompletion({
    inspectLogin: async () => loginStatus,
    saveSetup: () => { saves++; },
    close: async () => { closes++; },
    exit: code => exits.push(code),
    needsLogin: async () => { notices++; },
  });
  await completion.finish();
  expect([saves, closes, notices, exits]).toEqual([0, 0, 1, []]);
  loginStatus = "signed_in";
  await completion.finish();
  expect([saves, closes, notices, exits]).toEqual([1, 1, 1, [0]]);
});

test("concurrent finish requests share one verification and one close", async () => {
  let inspections = 0, saves = 0, closes = 0;
  const exits: number[] = [];
  const completion = createGeminiSetupCompletion({
    inspectLogin: async () => { inspections++; await Promise.resolve(); return "signed_in"; },
    saveSetup: () => { saves++; },
    close: async () => { closes++; },
    exit: code => exits.push(code),
    needsLogin: async () => {},
  });
  await Promise.all([completion.finish(), completion.finish(), completion.finish()]);
  expect([inspections, saves, closes, exits]).toEqual([1, 1, 1, [0]]);
});

test("cancel exits without claiming a verified login or connector", async () => {
  const actions: string[] = [];
  const completion = createGeminiSetupCompletion({
    inspectLogin: async () => { actions.push("inspect"); return "signed_in"; },
    saveSetup: () => { actions.push("save"); },
    close: async () => { actions.push("close"); },
    exit: code => { actions.push(`exit:${code}`); },
    needsLogin: async () => {},
  });
  await completion.cancel();
  await completion.finish();
  expect(actions).toEqual(["close", "exit:2"]);
});

test("closing the login window verifies and saves an existing Google session", async () => {
  const actions: string[] = [];
  let pending: Promise<void> | undefined;
  const completion = createGeminiSetupCompletion({
    inspectLogin: async () => { actions.push("inspect"); return "signed_in"; },
    saveSetup: () => { actions.push("save"); },
    close: async () => { actions.push("close"); },
    exit: code => { actions.push(`exit:${code}`); },
    needsLogin: async () => { actions.push("needs-login"); },
  });
  const onClose = createGeminiSetupWindowCloseHandler({
    isExiting: () => false,
    finish: completion.finish,
    perform: action => { pending = action(); },
  });
  let prevented = false;
  onClose({ preventDefault() { prevented = true; } });
  await pending;
  expect(prevented).toBe(true);
  expect(actions).toEqual(["inspect", "save", "close", "exit:0"]);
});
