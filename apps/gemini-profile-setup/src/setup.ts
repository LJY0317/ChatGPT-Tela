import type { GeminiLoginStatus } from "@tela/provider-gemini-web";
import type { WebProviderId } from "@tela/web-delegation-core";

export interface GeminiProfileSetupArguments {
  readonly provider: WebProviderId;
  readonly slot: number;
}

export function parseGeminiProfileSetupArguments(args: readonly string[]): GeminiProfileSetupArguments {
  let provider = "gemini";
  let slot = 1;
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === "--") continue;
    if (argument === "--provider") {
      provider = args[++index] ?? "";
    } else if (argument === "--slot") {
      slot = Number(args[++index]);
    } else {
      throw new Error(`unknown Gemini profile setup argument: ${argument}`);
    }
  }
  if (provider !== "gemini" && provider !== "ai-studio") throw new Error("Web profile setup only supports --provider gemini or ai-studio");
  if (!Number.isSafeInteger(slot) || slot < 1 || slot > 99) throw new Error("--slot must be an integer from 1 to 99");
  return Object.freeze({ provider, slot });
}

export function createGeminiSetupCompletion(input: {
  readonly inspectLogin: () => Promise<GeminiLoginStatus>;
  readonly saveSetup: () => void | Promise<void>;
  readonly close: () => Promise<void>;
  readonly exit: (code: number) => void;
  readonly needsLogin: (status: GeminiLoginStatus) => Promise<void>;
}) {
  let pending: Promise<void> | undefined;
  let closed = false;

  const run = (verify: boolean): Promise<void> => {
    if (closed) return Promise.resolve();
    if (pending) return pending;
    pending = Promise.resolve().then(async () => {
      if (verify) {
        const loginStatus = await input.inspectLogin();
        if (loginStatus !== "signed_in") {
          await input.needsLogin(loginStatus);
          return;
        }
        await input.saveSetup();
      }
      await input.close();
      closed = true;
      input.exit(verify ? 0 : 2);
    }).finally(() => { pending = undefined; });
    return pending;
  };

  return Object.freeze({ finish: () => run(true), cancel: () => run(false) });
}

export function createGeminiSetupWindowCloseHandler(input: {
  readonly isExiting: () => boolean;
  readonly finish: () => Promise<void>;
  readonly perform: (action: () => Promise<void>) => void;
}) {
  return (event: { preventDefault(): void }): void => {
    if (input.isExiting()) return;
    event.preventDefault();
    input.perform(input.finish);
  };
}
