/**
 * SWR hook over the shared module cache (`src/client/hooks/useSwrSuperfish.ts`).
 *
 * Guarantees:
 *  - First paint reads the module cache synchronously: a hit means `data` is
 *    already there and `isLoading === false` (0ms hydration, zero white flash).
 *  - Background revalidation is silent: `isValidating` flips, `data` never
 *    resets, so keep-alive pages never blink back to a loading placeholder.
 *  - A monotonic sequence guard plus an unmount flag discard stale responses
 *    (no race, no setState-after-unmount).
 *  - Subscribes to cache invalidations, so a write anywhere in the same domain
 *    refreshes this view without a manual reload callback.
 *  - `enabled: false` (keep-alive page currently hidden) issues zero requests and
 *    still performs a staleness check the moment it becomes active again.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fetchSuperfish } from "../api.ts";
import {
  barrierSuperfishCache,
  dropSuperfishCache,
  peekSuperfishCache,
  resolveSuperfishStaleTimeMs,
  subscribeSuperfishCache,
  writeSuperfishCache,
  type SuperfishCacheEntry,
} from "../cache.ts";

export interface UseSwrSuperfishOptions {
  /** Keep-alive gate: while false, no request is issued and no revalidation happens. */
  readonly enabled?: boolean;
  /** Freshness window override (defaults per endpoint, see `cache.ts`). */
  readonly staleTimeMs?: number;
  /** Per-request timeout override (defaults to the shared 12s / 45s policy). */
  readonly timeoutMs?: number;
  /** Revalidate when the host window regains focus / becomes visible (default false). */
  readonly revalidateOnFocus?: boolean;
}

export type SwrUpdater<T> = (previous: T | null) => T | null;

export interface UseSwrSuperfishResult<T> {
  readonly data: T | null;
  readonly error: { readonly code: string; readonly message: string } | null;
  /** True only while there is nothing to show yet (cache miss + request running). */
  readonly isLoading: boolean;
  /** True while a background revalidation is in flight (data stays on screen). */
  readonly isValidating: boolean;
  readonly fetchedAt: number;
  /** Host envelope `meta.ts` of the payload currently on screen. */
  readonly ts: string;
  readonly mutate: (next: T | null | SwrUpdater<T>) => void;
  readonly refresh: () => Promise<void>;
}

interface SwrState<T> {
  readonly path: string;
  readonly data: T | null;
  readonly fetchedAt: number;
  readonly ts: string;
}

function readState<T>(path: string): SwrState<T> {
  const entry = peekSuperfishCache<T>(path);
  return { path, data: entry?.data ?? null, fetchedAt: entry?.fetchedAt ?? 0, ts: entry?.ts ?? "" };
}

export function useSwrSuperfish<T>(
  path: string,
  options: UseSwrSuperfishOptions = {},
): UseSwrSuperfishResult<T> {
  const enabled = options.enabled !== false && path.length > 0;
  const staleTimeMs = options.staleTimeMs ?? (path ? resolveSuperfishStaleTimeMs(path) : 0);
  const timeoutMs = options.timeoutMs;
  const revalidateOnFocus = options.revalidateOnFocus === true;

  const [state, setState] = useState<SwrState<T>>(() => readState<T>(path));
  const [error, setError] = useState<{ readonly code: string; readonly message: string } | null>(null);
  const [validating, setValidating] = useState<boolean>(false);

  const seqRef = useRef<number>(0);
  const mountedRef = useRef<boolean>(true);
  /** Newest cache entry already rendered, used to adopt external writes. */
  const appliedAtRef = useRef<number>(state.path === path ? state.fetchedAt : 0);
  const stateRef = useRef(state);
  stateRef.current = state;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      // Invalidate every in-flight response for this mounted instance.
      seqRef.current += 1;
    };
  }, []);

  // A `path` change must not render the previous resource's payload for a frame.
  const current = useMemo<SwrState<T>>(
    () => (state.path === path ? state : readState<T>(path)),
    [path, state],
  );

  const applyEntry = useCallback(
    (path0: string, entry: SuperfishCacheEntry<T> | undefined): void => {
      if (!mountedRef.current || !entry) return;
      if (entry.fetchedAt <= appliedAtRef.current) return;
      appliedAtRef.current = entry.fetchedAt;
      setState({ path: path0, data: entry.data, fetchedAt: entry.fetchedAt, ts: entry.ts });
    },
    [],
  );

  const run = useCallback(async (): Promise<void> => {
    if (!path) return;
    const seq = seqRef.current + 1;
    seqRef.current = seq;
    setValidating(true);
    const res = await fetchSuperfish<T>(path, timeoutMs !== undefined ? { timeoutMs } : undefined);
    if (!mountedRef.current || seq !== seqRef.current) return;
    setValidating(false);
    if (res.ok) {
      const fetchedAt = Date.now();
      setError(null);
      appliedAtRef.current = fetchedAt;
      setState({ path, data: res.data, fetchedAt, ts: res.ts });
    } else {
      setError({ code: res.code, message: res.message });
    }
  }, [path, timeoutMs]);

  // A different resource must never inherit the previous error message, and
  // its cache entries must be compared against its own watermark — not the
  // previous path's (possibly much newer) timestamp. Use the watermark of the
  // payload this render actually shows for the new path: the cached entry on a
  // cold path switch, or the already-held state when returning to the path it
  // still belongs to (which may itself be older than the cache now).
  useEffect(() => {
    appliedAtRef.current = current.fetchedAt;
    setError(null);
  }, [path]);

  // Staleness check on mount / path change / activation (silent: never clears data).
  useEffect(() => {
    if (!enabled) return;
    const entry = peekSuperfishCache<T>(path);
    if (entry && entry.fetchedAt > appliedAtRef.current) {
      // Another page (or a direct `fetchSuperfish` call) already refreshed this
      // key while we were hidden — adopt it instead of issuing a duplicate GET,
      // but still revalidate it below when it is already past its freshness TTL.
      applyEntry(path, entry);
    }
    const latest = peekSuperfishCache<T>(path);
    const fresh = latest !== undefined && Date.now() - latest.fetchedAt <= staleTimeMs;
    if (!fresh) void run();
  }, [applyEntry, enabled, path, run, staleTimeMs]);

  // Domain invalidation → silent revalidate (data stays on screen meanwhile).
  useEffect(() => {
    if (!enabled) return;
    return subscribeSuperfishCache(path, () => {
      const entry = peekSuperfishCache<T>(path);
      if (entry) applyEntry(path, entry);
      void run();
    });
  }, [applyEntry, enabled, path, run]);

  // Optional focus/visibility revalidation for views that must not go stale.
  useEffect(() => {
    if (!enabled || !revalidateOnFocus || typeof window === "undefined") return;
    const revalidateIfStale = (): void => {
      const entry = peekSuperfishCache<T>(path);
      if (!entry || Date.now() - entry.fetchedAt > staleTimeMs) void run();
    };
    const onVisibility = (): void => {
      if (typeof document !== "undefined" && document.hidden) return;
      revalidateIfStale();
    };
    window.addEventListener("focus", revalidateIfStale);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    return () => {
      window.removeEventListener("focus", revalidateIfStale);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    };
  }, [enabled, path, revalidateOnFocus, run, staleTimeMs]);

  const mutate = useCallback(
    (next: T | null | SwrUpdater<T>): void => {
      const previous = stateRef.current;
      const base = previous.path === path ? previous : readState<T>(path);
      const value =
        typeof next === "function" ? (next as SwrUpdater<T>)(base.data) : (next as T | null);
      const fetchedAt = Date.now();
      if (value === null) {
        // Clearing must also drop the durable cache entry; otherwise a remount
        // or another surface would resurrect the value that was just cleared.
        dropSuperfishCache(path);
      } else {
        // A GET already in flight for this key must not overwrite the
        // optimistic value (or be reused by the next surface asking for it).
        barrierSuperfishCache(path);
        writeSuperfishCache<T>(path, {
          data: value,
          ts: "",
          fetchedAt,
          durationMs: 0,
        });
      }
      // Optimistic state wins over any read that was already in flight.
      seqRef.current += 1;
      setValidating(false);
      appliedAtRef.current = fetchedAt;
      if (mountedRef.current) setState({ path, data: value, fetchedAt, ts: "" });
    },
    [path],
  );

  const refresh = useCallback(async (): Promise<void> => {
    await run();
  }, [run]);

  return {
    data: current.data,
    error,
    // A failed request with no cached data is settled, not loading forever.
    isLoading: current.data === null && validating,
    isValidating: validating,
    fetchedAt: current.fetchedAt,
    ts: current.ts,
    mutate,
    refresh,
  };
}
