import type { RemoteMcpIngressObservation, RemoteMcpRouteState } from "@tela/gateway";

interface IngressRuntime {
  drain(signal?: AbortSignal): Promise<void>;
  close(): Promise<void>;
}

interface RemoteMcpIngressOptions {
  readonly configured: boolean;
  readonly allowed: () => boolean;
  readonly start: (signal: AbortSignal) => Promise<IngressRuntime>;
  readonly releaseOwnedRoute?: (signal: AbortSignal) => Promise<"absent" | "preserved">;
  readonly retryMs?: number;
}

/** One owner for the public listener. Reconcile on startup or an authenticated
 * local owner request, not on a polling loop. Only enabled startup is retried.
 * Normal daemon shutdown retains the established route as before. */
export class RemoteMcpIngressController {
  readonly #input: RemoteMcpIngressOptions;
  #observation: RemoteMcpIngressObservation;
  #runtime: IngressRuntime | undefined;
  #mustClose = false;
  #startUncertain = false;
  #requested = false;
  #job: Promise<void> | undefined;
  #startAbort: AbortController | undefined;
  #retry: ReturnType<typeof setTimeout> | undefined;
  readonly #shutdown = new AbortController();
  #shutdownJob: Promise<void> | undefined;

  constructor(input: RemoteMcpIngressOptions) {
    this.#input = input;
    this.#observation = input.configured
      ? { transportState: "not-listening", routeState: input.releaseOwnedRoute ? "unknown" : "external" }
      : { transportState: "unconfigured", routeState: "unconfigured" };
  }

  get observation(): RemoteMcpIngressObservation { return { ...this.#observation }; }

  #set(transportState: RemoteMcpIngressObservation["transportState"], routeState = this.#observation.routeState): void {
    this.#observation = { transportState, routeState };
  }

  #allowed(): boolean {
    try { return this.#input.configured && this.#input.allowed() === true; }
    catch { return false; }
  }

  #clearRetry(): void {
    if (this.#retry) clearTimeout(this.#retry);
    this.#retry = undefined;
  }

  /** Apply the current persisted intent. The RPC never carries an arbitrary
   * route, port or policy value. Repeated requests coalesce. */
  apply(): void {
    if (!this.#input.configured || this.#shutdown.signal.aborted) return;
    this.#clearRetry();
    this.#requested = true;
    if (!this.#allowed()) {
      if (this.#runtime) this.#mustClose = true;
      this.#startAbort?.abort();
    }
    this.#kick();
  }

  #kick(): void {
    if (this.#job || !this.#requested || this.#shutdown.signal.aborted) return;
    const job = this.#run();
    this.#job = job;
    void job.finally(() => {
      if (this.#job === job) this.#job = undefined;
      this.#kick();
    });
  }

  async #run(): Promise<void> {
    while (this.#requested && !this.#shutdown.signal.aborted) {
      this.#requested = false;
      try { await this.#reconcile(); }
      catch {
        if (!this.#shutdown.signal.aborted) this.#set("cleanup-failed", "unknown");
      }
    }
  }

  async #reconcile(): Promise<void> {
    const enabled = this.#allowed();
    const runtime = this.#runtime;
    if (runtime && (!enabled || this.#mustClose)) {
      // Never close an accepted tool call or its POST response merely because
      // a local user paused admission. A daemon shutdown remains a separate action.
      this.#mustClose = true;
      this.#set("draining");
      await runtime.drain(this.#shutdown.signal);
      if (this.#shutdown.signal.aborted) return;
      this.#set("closing");
      await runtime.close();
      this.#runtime = undefined;
      this.#mustClose = false;
      this.#startUncertain = false;
      this.#set("not-listening");
    }
    if (this.#shutdown.signal.aborted) return;

    if (!enabled) {
      // Also handles a disabled restart after an interrupted prior route
      // release. Never acquire or recreate the route just to remove it.
      const transport = this.#startUncertain ? "unknown" : "not-listening";
      this.#set(transport, this.#input.releaseOwnedRoute ? "unknown" : "external");
      if (this.#input.releaseOwnedRoute) {
        let route: RemoteMcpRouteState = "unknown";
        try {
          route = await this.#input.releaseOwnedRoute(AbortSignal.any([this.#shutdown.signal, AbortSignal.timeout(15_000)]));
        } catch { /* Retain unknown; an explicit owner apply can re-observe and retry. */ }
        this.#set(transport, route);
      }
      return;
    }

    if (this.#runtime || !this.#allowed()) return;
    const startAbort = new AbortController();
    this.#startAbort = startAbort;
    this.#set("starting", this.#input.releaseOwnedRoute ? "unknown" : "external");
    try {
      this.#runtime = await this.#input.start(AbortSignal.any([startAbort.signal, this.#shutdown.signal]));
      this.#startUncertain = false;
      this.#set("listening", this.#input.releaseOwnedRoute ? "present" : "external");
      if (!this.#allowed() || startAbort.signal.aborted) {
        this.#mustClose = true;
        this.#requested = true;
      }
    } catch {
      // Retire this attempt even if its provider failed during cleanup. A
      // future successful listener must never re-authorize an old attempt.
      startAbort.abort();
      this.#startUncertain = true;
      this.#set("start-failed");
      if (!this.#shutdown.signal.aborted && !this.#requested && this.#allowed()) {
        this.#retry = setTimeout(() => {
          this.#retry = undefined;
          this.apply();
        }, this.#input.retryMs ?? 5_000);
      }
    } finally { this.#startAbort = undefined; }
  }

  /** Ordinary service shutdown is not the explicit remote-off operation. */
  shutdown(): Promise<void> {
    if (this.#shutdownJob) return this.#shutdownJob;
    this.#shutdown.abort();
    this.#clearRetry();
    this.#startAbort?.abort();
    this.#shutdownJob = (async () => {
      await this.#job;
      if (this.#runtime) {
        await this.#runtime.close();
        this.#runtime = undefined;
      }
    })().catch(error => { this.#shutdownJob = undefined; throw error; });
    return this.#shutdownJob;
  }
}
