/**
 * Request-sequence race-condition guard hook (`src/client/hooks/useRequestGuard.ts`).
 * Prevents stale out-of-order async responses from overwriting newer UI state,
 * with optional `AbortController` cancellation and automatic unmount invalidation.
 */
import { useEffect, useMemo, useRef } from "react";

export interface RequestGuardToken {
  readonly seq: number;
  readonly signal?: AbortSignal;
  readonly isCurrent: () => boolean;
}

export interface RequestGuard {
  /** Increment sequence number (and optionally create an AbortController aborting prior ones). */
  next(options?: { readonly abortable?: boolean }): RequestGuardToken;
  /** Check whether `seq` is still the latest active request. */
  isCurrent(seq: number): boolean;
  /** Invalidate all in-flight requests and abort any active controller. */
  invalidate(): void;
}

export function useRequestGuard(): RequestGuard {
  const seqRef = useRef<number>(0);
  const controllerRef = useRef<AbortController | null>(null);

  const guard = useMemo<RequestGuard>(() => {
    const abortPrev = (): void => {
      if (controllerRef.current) {
        controllerRef.current.abort();
        controllerRef.current = null;
      }
    };

    const invalidate = (): void => {
      seqRef.current += 1;
      abortPrev();
    };

    const isCurrent = (seq: number): boolean => seq === seqRef.current;

    const next = (options?: { readonly abortable?: boolean }): RequestGuardToken => {
      abortPrev();
      const seq = ++seqRef.current;
      if (options?.abortable) {
        const controller = new AbortController();
        controllerRef.current = controller;
        return {
          seq,
          signal: controller.signal,
          isCurrent: () => seq === seqRef.current && !controller.signal.aborted,
        };
      }
      return {
        seq,
        isCurrent: () => seq === seqRef.current,
      };
    };

    return { next, isCurrent, invalidate };
  }, []);

  useEffect(() => {
    return () => {
      guard.invalidate();
    };
  }, [guard]);

  return guard;
}
