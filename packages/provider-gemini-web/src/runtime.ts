import { join } from "node:path";
import type { BrowserHost } from "@tela/browser-host";
import { GeminiWebChatProvider, type GeminiWebChatProviderOptions } from "./chat";
import type { GeminiApprovalPolicy } from "./approval";
import type { GeminiWebProfile } from "./index";
import { GeminiTaskAdapter } from "./task";

export interface GeminiWebRuntimeOptions extends Pick<GeminiWebChatProviderOptions, "listTranscripts" | "onActivity" | "attachments"> {
  readonly profile: GeminiWebProfile;
  readonly browserHost: BrowserHost;
  readonly connectorName?: string;
  readonly approvalPolicy?: GeminiApprovalPolicy;
  readonly model?: string;
  readonly wrapProvider?: (provider: GeminiWebChatProvider) => GeminiWebChatProvider;
  readonly effort?: string;
}

export interface GeminiWebRuntime {
  readonly profile: GeminiWebProfile;
  readonly browserHost: BrowserHost;
  readonly provider: GeminiWebChatProvider;
  readonly tasks: GeminiTaskAdapter;
  close(): Promise<void>;
}

export function createGeminiWebRuntime(options: GeminiWebRuntimeOptions): GeminiWebRuntime {
  const { profile, browserHost } = options;
  const rawProvider = new GeminiWebChatProvider({
    browserHost,
    profileSlot: profile.slot,
    profileUserDataDir: profile.userDataDir,
    ...(options.approvalPolicy !== undefined ? { approvalPolicy: options.approvalPolicy } : {}),
    ...(options.connectorName ? { connectorName: options.connectorName } : {}),
    ...(options.attachments?.length ? { attachments: options.attachments } : {}),
    ...(options.model ? { model: options.model } : {}),
    ...(options.effort !== undefined ? { effort: options.effort } : {}),
    ...(options.listTranscripts ? { listTranscripts: options.listTranscripts } : {}),
    ...(options.onActivity ? { onActivity: options.onActivity } : {}),
    entrypoint: profile.entrypoint,
  });
  const provider = options.wrapProvider?.(rawProvider) ?? rawProvider;
  const tasks = new GeminiTaskAdapter({
    provider,
    profileSlot: profile.slot,
    storageDirectory: join(profile.profileRoot, "gemini-tasks", "Profile" + profile.slot),
  });

  let closing: Promise<void> | undefined;
  return Object.freeze({
    profile,
    browserHost,
    provider,
    tasks,
    close() {
      closing ??= (async () => {
        try {
          await tasks.close();
        } finally {
          await browserHost.close();
        }
      })();
      return closing;
    },
  });
}
