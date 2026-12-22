/** How long running work may show no activity before Tela says so. It never stops the work. */
export const QUIET_NOTICE_MS = 15 * 60 * 1000;

export interface QuietWatch {
  readonly lastActivityAt: number;
  readonly lastActivity: string | undefined;
  active(activity?: string): void;
  stop(): void;
}

/** Calls notify once per full quiet interval. Activity only stores a time, so frequent events stay cheap. */
export function watchQuiet(notify: (quietMs: number, lastActivity: string | undefined) => void,
  intervalMs = QUIET_NOTICE_MS): QuietWatch {
  let lastActivityAt = Date.now();
  let lastActivity: string | undefined;
  let notifiedAt = 0;
  let timer: ReturnType<typeof setTimeout>;
  const arm = (delay: number) => {
    timer = setTimeout(() => {
      const now = Date.now();
      const due = Math.max(lastActivityAt, notifiedAt) + intervalMs;
      if (now >= due) {
        notifiedAt = now;
        notify(now - lastActivityAt, lastActivity);
      }
      arm(Math.max(1, Math.max(lastActivityAt, notifiedAt) + intervalMs - now));
    }, delay);
    timer.unref?.();
  };
  arm(intervalMs);
  return {
    get lastActivityAt() { return lastActivityAt; },
    get lastActivity() { return lastActivity; },
    active(activity) { lastActivityAt = Date.now(); if (activity) lastActivity = activity; },
    stop() { clearTimeout(timer); },
  };
}

export function quietNotice(quietMs: number, lastActivity: string | undefined, next: string): string {
  const minutes = Math.max(1, Math.floor(quietMs / 60_000));
  return `No activity for ${minutes} minute${minutes === 1 ? "" : "s"}${lastActivity ? ` (last: ${lastActivity})` : ""}. Tela is still waiting and has not stopped the work. ${next}`;
}
