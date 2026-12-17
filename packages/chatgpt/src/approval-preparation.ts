import { withInputQueueWaitObserver } from "@tela/browser-host";

/** Mechanical approval preparation only; this scope never dispatches browser input. */
const PREPARATION_TIMEOUT_MS = 5_000;

export interface ApprovalPreparationTiming {
  readonly queueWaitMs: number;
  readonly rendererDurationMs: number;
}

export async function prepareApprovalWithinDeadline<T>(
  prepare: (signal: AbortSignal) => Promise<T>,
  ownerSignal?: AbortSignal,
  consentDelayMs = 0,
  onSettled?: (timing: ApprovalPreparationTiming) => void,
  rendererBudgetMs = PREPARATION_TIMEOUT_MS,
): Promise<T> {
  const scope = new AbortController();
  const forwardAbort = () => scope.abort(ownerSignal!.reason);
  const timeoutError = () => new DOMException(
    "ChatGPT approval preparation timed out before input dispatch", "TimeoutError",
  );
  let rejectAborted!: () => void;
  const expired = new Promise<never>((_, reject) => {
    rejectAborted = () => reject(scope.signal.reason);
    scope.signal.addEventListener("abort", rejectAborted, { once: true });
  });
  ownerSignal?.addEventListener("abort", forwardAbort, { once: true });

  let remainingMs = Math.max(1, rendererBudgetMs + consentDelayMs);
  let suspendedCount = 0;
  let runningSince: number | undefined;
  let suspendedSince: number | undefined;
  let queueWaitMs = 0;
  let rendererDurationMs = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clearActiveTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const startTimer = () => {
    if (scope.signal.aborted || suspendedCount > 0 || timer !== undefined) return;
    if (remainingMs <= 0) {
      scope.abort(timeoutError());
      return;
    }
    runningSince = performance.now();
    timer = setTimeout(() => {
      timer = undefined;
      if (runningSince !== undefined) {
        rendererDurationMs += Math.max(0, performance.now() - runningSince);
        runningSince = undefined;
      }
      remainingMs = 0;
      scope.abort(timeoutError());
    }, remainingMs);
  };

  const suspend = () => {
    let released = false;
    if (suspendedCount === 0) {
      clearActiveTimer();
      if (runningSince !== undefined) {
        const elapsed = Math.max(0, performance.now() - runningSince);
        rendererDurationMs += elapsed;
        remainingMs = Math.max(0, remainingMs - elapsed);
        runningSince = undefined;
      }
      suspendedSince = performance.now();
    }
    suspendedCount += 1;
    return () => {
      if (released) return;
      released = true;
      suspendedCount = Math.max(0, suspendedCount - 1);
      if (suspendedCount === 0) {
        if (suspendedSince !== undefined) {
          queueWaitMs += Math.max(0, performance.now() - suspendedSince);
          suspendedSince = undefined;
        }
        startTimer();
      }
    };
  };

  if (ownerSignal?.aborted) forwardAbort();
  startTimer();
  try {
    // Attach handlers to both outcomes, including a provider which ignores cancellation.
    // Its late scroll/read completion can never reach the caller's dispatch boundary.
    return await Promise.race([expired, withInputQueueWaitObserver({ suspend }, () => {
      scope.signal.throwIfAborted();
      return prepare(scope.signal);
    })]);
  } finally {
    clearActiveTimer();
    const now = performance.now();
    if (runningSince !== undefined) {
      rendererDurationMs += Math.max(0, now - runningSince);
      runningSince = undefined;
    }
    if (suspendedSince !== undefined) {
      queueWaitMs += Math.max(0, now - suspendedSince);
      suspendedSince = undefined;
    }
    ownerSignal?.removeEventListener("abort", forwardAbort);
    scope.signal.removeEventListener("abort", rejectAborted);
    onSettled?.({
      queueWaitMs: Math.max(0, Math.round(queueWaitMs)),
      rendererDurationMs: Math.max(0, Math.round(rendererDurationMs)),
    });
  }
}
