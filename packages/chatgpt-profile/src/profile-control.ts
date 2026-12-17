import { randomUUID } from "node:crypto";
import { BROWSER_INSPECTION_INPUT, BROWSER_USER_HIDE, type BrowserHost, type BrowserSurfaceLease } from "@tela/browser-host";
import { withDiagnosticContext } from "@tela/core";
import { observeChatGptAccountIdentity, type ChatGptAccountIdentity, type ChatGptCapabilities, type ChatGptPromptProvider } from "@tela/chatgpt";

export interface ChatGptProfileObservation {
  readonly capabilities: ChatGptCapabilities;
  readonly account: ChatGptAccountIdentity;
}

export type ChatGptAccountIdentityObserver = (
  surface: BrowserSurfaceLease,
  signal?: AbortSignal,
  timing?: { readonly leaseAcquireDurationMs?: number },
) => Promise<ChatGptAccountIdentity>;

export interface ElectronProfileSetupSurface {
  readonly leaseId: string;
  /** Exact owner-bound user-close signal, not account or turn authority. */
  onUserHide(observer: () => void): () => void;
  probeChatGptProfile(signal?: AbortSignal): Promise<ChatGptProfileObservation>;
  reveal(): Promise<void>;
  close(): Promise<void>;
}

export interface ChatGptProfileControl {
  openProfileSetupSurface(options?: { readonly reveal?: boolean }): Promise<ElectronProfileSetupSurface>;
  close(): Promise<void>;
}

async function proveReadiness(
  surface: Parameters<Pick<ChatGptPromptProvider, "observeCapabilities">["observeCapabilities"]>[0],
  provider: Pick<ChatGptPromptProvider, "observeCapabilities">,
  signal?: AbortSignal,
): Promise<ChatGptCapabilities> {
  const observation = await provider.observeCapabilities(surface, signal);
  if (observation.state !== "proven") {
    throw new Error(
      `ChatGPT profile readiness is not proven: ${observation.state}; ${observation.evidence.join("; ")}`,
    );
  }
  if (!observation.value.observed.has("composer")) {
    throw new Error("ChatGPT profile readiness is missing a composer");
  }
  return observation.value;
}

async function proveProfile(
  surface: Parameters<Pick<ChatGptPromptProvider, "observeCapabilities">["observeCapabilities"]>[0],
  provider: Pick<ChatGptPromptProvider, "observeCapabilities">,
  accountIdentityObserver: ChatGptAccountIdentityObserver,
  signal?: AbortSignal,
): Promise<ChatGptProfileObservation> {
  // Authentication has its own contract and does not require an editable composer.
  // Prove it first so a signed-out page cannot become a generic hydration timeout.
  const account = await accountIdentityObserver(surface, signal);
  const capabilities = await proveReadiness(surface, provider, signal);
  return Object.freeze({ capabilities, account });
}

/**
 * Own only non-consequential ChatGPT profile-control surfaces.
 *
 * Readiness observes one isolated surface and submits nothing. Setup surfaces may be revealed for
 * human login/Developer Mode/connector preparation, but they never receive Native turn authority or
 * an MCP bearer. The BrowserHost itself remains caller-owned.
 */
export function createChatGptProfileControl(input: {
  readonly browserHost: BrowserHost;
  readonly provider: Pick<ChatGptPromptProvider, "observeCapabilities">;
  readonly accountIdentityObserver?: ChatGptAccountIdentityObserver;
  readonly diagnosticProfileFingerprint?: string;
}): ChatGptProfileControl {
  const setupLeases = new Set<string>();
  let closed = false;
  let closing: Promise<void> | undefined;

  const requireOpen = (): void => {
    if (closed || closing) throw new Error("ChatGPT profile control is closing");
  };
  const identityObserver = input.accountIdentityObserver ?? observeChatGptAccountIdentity;
  const accountIdentityObserver: ChatGptAccountIdentityObserver = (surface, signal, timing) => input.diagnosticProfileFingerprint
    ? withDiagnosticContext({ profile_fingerprint: input.diagnosticProfileFingerprint }, () => identityObserver(surface, signal, timing))
    : identityObserver(surface, signal, timing);

  return Object.freeze({
    async openProfileSetupSurface(options: { readonly reveal?: boolean } = {}) {
      requireOpen();
      const lease = await input.browserHost.acquire({
        taskId: "chatgpt-tela-profile-setup",
        epochId: `setup-${randomUUID()}`,
      });
      try {
        if (options.reveal !== false) {
          lease.capability(BROWSER_INSPECTION_INPUT)?.setInteractive(true);
        }
        if (options.reveal !== false) await lease.reveal();
      } catch (error) {
        await input.browserHost.release(lease.leaseId).catch(() => {});
        throw error;
      }
      setupLeases.add(lease.leaseId);
      let surfaceClosed = false;
      const subscriptions = new Set<() => void>();
      const requireSurfaceOpen = (): void => {
        if (surfaceClosed || !setupLeases.has(lease.leaseId)) {
          throw new Error("ChatGPT profile setup surface is closed");
        }
      };
      return Object.freeze({
        leaseId: lease.leaseId,
        onUserHide(observer: () => void) {
          requireSurfaceOpen();
          const events = lease.capability(BROWSER_USER_HIDE);
          if (!events) throw new Error("owned browser does not expose user-close observation");
          const unsubscribe = events.onUserHide(observer);
          subscriptions.add(unsubscribe);
          return () => { subscriptions.delete(unsubscribe); unsubscribe(); };
        },
        async probeChatGptProfile(signal?: AbortSignal) {
          requireSurfaceOpen();
          return proveProfile(lease, input.provider, accountIdentityObserver, signal);
        },
        async reveal() {
          requireSurfaceOpen();
          lease.capability(BROWSER_INSPECTION_INPUT)?.setInteractive(true);
          await lease.reveal();
        },
        async close() {
          if (surfaceClosed) return;
          for (const unsubscribe of subscriptions) unsubscribe();
          subscriptions.clear();
          if (setupLeases.has(lease.leaseId)) {
            await input.browserHost.release(lease.leaseId);
            setupLeases.delete(lease.leaseId);
          }
          surfaceClosed = true;
        },
      });
    },
    close() {
      if (closing) return closing;
      if (closed) return Promise.resolve();
      closing = (async () => {
        const leases = [...setupLeases];
        const results = await Promise.allSettled(leases.map(async leaseId => {
          await input.browserHost.release(leaseId);
          setupLeases.delete(leaseId);
        }));
        const failures = results
          .filter((result): result is PromiseRejectedResult => result.status === "rejected")
          .map(result => result.reason);
        if (failures.length > 0) {
          throw new AggregateError(failures, `${failures.length} ChatGPT profile-control surface(s) failed to close`);
        }
        closed = true;
      })().finally(() => {
        closing = undefined;
      });
      return closing;
    },
  });
}
