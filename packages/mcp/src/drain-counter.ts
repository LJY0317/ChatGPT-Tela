/** Tracks only admitted work, never starts polling or cancels the work itself. */
export class McpDrainCounter {
  #count = 0;
  readonly #waiters = new Set<() => void>();

  enter(): () => void {
    this.#count++;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.#count--;
      if (!this.#count) for (const notify of [...this.#waiters]) notify();
    };
  }

  wait(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (!this.#count) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        this.#waiters.delete(idle);
        signal?.removeEventListener("abort", abort);
      };
      const idle = () => { cleanup(); resolve(); };
      const abort = () => { cleanup(); reject(signal!.reason); };
      this.#waiters.add(idle);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }
}
