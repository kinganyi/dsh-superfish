/**
 * Strictly-serialized polling hook (`src/client/hooks/usePolling.ts`).
 * Uses recursive `setTimeout` instead of `setInterval` so slow responses never pile up,
 * automatically pauses while `document.hidden` is true (by default), and cancels on unmount.
 */
import { useEffect, useRef } from "react";

export interface UsePollingOptions {
  readonly enabled: boolean;
  readonly intervalMs: number;
  /** Execute once immediately when `enabled` becomes true (default false). */
  readonly immediate?: boolean;
  /** Skip ticks while the host tab is hidden (default true). */
  readonly pauseWhenHidden?: boolean;
}

export function usePolling(
  task: () => Promise<void> | void,
  options: UsePollingOptions,
): void {
  const { enabled, intervalMs, immediate = false, pauseWhenHidden = true } = options;
  const taskRef = useRef(task);
  taskRef.current = task;

  useEffect(() => {
    if (!enabled || intervalMs <= 0) return;

    let cancelled = false;
    let inFlight = false;
    let timerId: ReturnType<typeof setTimeout> | null = null;

    const clearTimer = (): void => {
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
    };

    const scheduleNext = (): void => {
      if (cancelled) return;
      clearTimer();
      timerId = setTimeout(() => {
        timerId = null;
        void tick();
      }, intervalMs);
    };

    const tick = async (): Promise<void> => {
      if (cancelled || inFlight) return;
      if (pauseWhenHidden && typeof document !== "undefined" && document.hidden) {
        scheduleNext();
        return;
      }
      inFlight = true;
      try {
        await taskRef.current();
      } catch {
        // Polling tasks own their own error presentation; never break the loop on transient rejects
      } finally {
        inFlight = false;
        if (!cancelled) {
          scheduleNext();
        }
      }
    };

    const onVisibilityChange = (): void => {
      if (!pauseWhenHidden || cancelled || inFlight) return;
      if (typeof document !== "undefined" && !document.hidden) {
        clearTimer();
        void tick();
      }
    };

    if (pauseWhenHidden && typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }

    if (immediate) {
      void tick();
    } else {
      scheduleNext();
    }

    return () => {
      cancelled = true;
      clearTimer();
      if (pauseWhenHidden && typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    };
  }, [enabled, intervalMs, immediate, pauseWhenHidden]);
}
