// @vitest-environment jsdom
/**
 * O-02 client regressions for the SWR cache / in-flight dedupe / hook lifecycle:
 *  - BUG-FE1: a write invalidation must not reuse a pre-write in-flight GET, and
 *    that old response must never be written back into the cache afterwards.
 *  - BUG-FE2: reactivation adopts a newer cache entry then still checks TTL;
 *    a settled error is not a permanent loading state; domain invalidation
 *    covers /stations (projects) and /vault (storage/corpus); mutate(null)
 *    clears the cached value.
 */
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSwrSuperfish } from "../src/client/hooks/useSwrSuperfish.ts";
import {
  clearSuperfishCache,
  invalidateSuperfishByMutation,
  peekSuperfishCache,
  peekSuperfishInflight,
  resolveSuperfishInvalidationPrefixes,
  trackSuperfishInflight,
  writeSuperfishCache,
} from "../src/client/cache.ts";

interface FakeFetchResponse {
  readonly ok: boolean;
  readonly status: number;
  text(): Promise<string>;
}

function jsonResponse(data: unknown, status = 200): FakeFetchResponse {
  const ok = status >= 200 && status < 300;
  return {
    ok,
    status,
    text: async () => JSON.stringify({
      ok,
      data: ok ? data : null,
      error: ok ? null : { code: "TEST_FAILURE", message: "stub failure" },
      meta: { ts: new Date().toISOString(), durationMs: 1 },
    }),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

let seq = 0;
function uniquePath(tag: string): string {
  seq += 1;
  return `/o02-${tag}-${String(seq)}-${String(Date.now())}`;
}

beforeEach(() => {
  clearSuperfishCache();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("O-02 cache / useSwrSuperfish regressions", () => {
  it("在途 GET 遇写入失效：不再复用在途旧请求，旧响应晚到也不毒化新缓存", async () => {
    seq += 1;
    const path = `/projects/o02-race-${String(seq)}-${String(Date.now())}`;
    const oldRead = deferred<FakeFetchResponse>();
    const freshRead = deferred<FakeFetchResponse>();
    let gets = 0;
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(path)) {
        gets += 1;
        return gets === 1 ? oldRead.promise : freshRead.promise;
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useSwrSuperfish<string>(path, { staleTimeMs: 60_000 }));
    await waitFor(() => expect(gets).toBe(1));
    expect(result.current.isLoading).toBe(true);

    // A successful write invalidates the domain while the first GET is pending.
    await act(async () => {
      invalidateSuperfishByMutation(`${path}-write`);
    });
    await waitFor(() => expect(gets).toBe(2));
    expect(peekSuperfishInflight(path)).toBeDefined();

    // The post-write read answers first.
    await act(async () => {
      freshRead.resolve(jsonResponse("fresh-after-write"));
    });
    await waitFor(() => expect(result.current.data).toBe("fresh-after-write"));
    expect(peekSuperfishCache<string>(path)?.data).toBe("fresh-after-write");

    // The pre-write GET answers late; it must be ignored by both cache and hook.
    await act(async () => {
      oldRead.resolve(jsonResponse("stale-before-write"));
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(peekSuperfishCache<string>(path)?.data).toBe("fresh-after-write");
    expect(result.current.data).toBe("fresh-after-write");
    expect(peekSuperfishInflight(path)).toBeUndefined();
    expect(gets).toBe(2);
  });

  it("激活时采纳了别的页面写入的更新缓存后，仍按 TTL 判断并补一次后台刷新（不再早退）", async () => {
    const path = uniquePath("adopt");
    writeSuperfishCache(path, { data: "initial-hidden", ts: "", fetchedAt: 1_000, durationMs: 0 });
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse("network-fresh")));
    vi.stubGlobal("fetch", fetchMock);

    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useSwrSuperfish<string>(path, { enabled, staleTimeMs: 0 }),
      { initialProps: { enabled: false } },
    );
    expect(result.current.data).toBe("initial-hidden");
    expect(fetchMock).not.toHaveBeenCalled();

    // Another page refreshed the same key while this hook was hidden — already stale (TTL=0).
    writeSuperfishCache(path, { data: "adopted-but-stale", ts: "", fetchedAt: 2_000, durationMs: 0 });
    rerender({ enabled: true });

    expect(result.current.data).toBe("adopted-but-stale");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.data).toBe("network-fresh"));
  });

  it("切到另一 path 再切回：仍采纳隐藏期间写入的更新缓存（appliedAtRef 按新 path 自己归零，不吞回归数据）", async () => {
    const pathA = uniquePath("path-a");
    const pathB = uniquePath("path-b");
    const now = Date.now();
    writeSuperfishCache(pathA, { data: "A-old", ts: "", fetchedAt: now, durationMs: 0 });
    writeSuperfishCache(pathB, { data: "B-cached", ts: "", fetchedAt: now, durationMs: 0 });
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse("unexpected-network")));
    vi.stubGlobal("fetch", fetchMock);

    const { result, rerender } = renderHook(
      ({ path }: { path: string }) => useSwrSuperfish<string>(path, { staleTimeMs: 60_000 }),
      { initialProps: { path: pathA } },
    );
    expect(result.current.data).toBe("A-old");
    expect(fetchMock).not.toHaveBeenCalled();

    rerender({ path: pathB });
    expect(result.current.data).toBe("B-cached");
    expect(fetchMock).not.toHaveBeenCalled();

    // Another surface updates A while this hook shows B.
    writeSuperfishCache(pathA, { data: "A-new-from-other-page", ts: "", fetchedAt: now + 10, durationMs: 0 });
    rerender({ path: pathA });
    expect(result.current.data).toBe("A-new-from-other-page");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("无缓存数据时请求失败：isLoading 结束（不再永转圈），错误保留且 isValidating 归零", async () => {
    const path = uniquePath("loading-error");
    const pending = deferred<FakeFetchResponse>();
    const fetchMock = vi.fn(() => pending.promise);
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useSwrSuperfish<string>(path));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.isValidating).toBe(true));
    expect(result.current.isLoading).toBe(true);
    expect(result.current.data).toBeNull();

    await act(async () => {
      pending.resolve(jsonResponse(null, 500));
    });
    await waitFor(() => expect(result.current.error).not.toBeNull());
    expect(result.current.isValidating).toBe(false);
    expect(result.current.isLoading).toBe(false);
    expect(result.current.data).toBeNull();
  });

  it("写入失效同时清理命中的在途 GET；不影响其他域的请求", () => {
    const inFlight = deferred<string>();
    seq += 1;
    const suffix = `${String(seq)}-${String(Date.now())}`;
    const projectsPath = `/projects/o02-inflight-${suffix}`;
    const botsPath = `/bots/o02-inflight-${suffix}`;
    trackSuperfishInflight(projectsPath, inFlight.promise);
    trackSuperfishInflight(botsPath, inFlight.promise);
    invalidateSuperfishByMutation(`${projectsPath}-write`);
    expect(peekSuperfishInflight(projectsPath)).toBeUndefined();
    expect(peekSuperfishInflight(botsPath)).toBe(inFlight.promise);
  });

  it("跨域失效映射补齐 /stations 与 /vault（项目 ↔ 驻点计数、存储 ↔ 知识库）", () => {
    expect(resolveSuperfishInvalidationPrefixes("/projects/p1/memberships/m1/runtime-node")).toContain("/stations");
    expect(resolveSuperfishInvalidationPrefixes("/rooms/r1/messages")).toContain("/stations");
    expect(resolveSuperfishInvalidationPrefixes("/storage/reconcile")).toContain("/vault");
    expect(resolveSuperfishInvalidationPrefixes("/corpus/overview")).toContain("/vault");
  });

  it("mutate(null) 真正清缓存（重挂载不会复活旧值），并压过在途 GET", async () => {
    const path = uniquePath("mutate-null");
    writeSuperfishCache(path, { data: "cached-value", ts: "", fetchedAt: Date.now(), durationMs: 0 });
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse("late-network-value")));
    vi.stubGlobal("fetch", fetchMock);

    const { result, unmount } = renderHook(() => useSwrSuperfish<string>(path, { staleTimeMs: 60_000 }));
    expect(result.current.data).toBe("cached-value");
    act(() => {
      result.current.mutate(null);
    });
    expect(result.current.data).toBeNull();
    expect(peekSuperfishCache(path)).toBeUndefined();
    expect(result.current.isLoading).toBe(false);
    unmount();

    // A fresh mount after a real clear fetches again instead of hydrating the old cache entry.
    const second = renderHook(() => useSwrSuperfish<string>(path));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(second.result.current.data).toBe("late-network-value"));
  });

  it("mutate(乐观值) 压过在途旧 GET：旧响应不再写回缓存，也不污染后续刷新", async () => {
    const path = uniquePath("mutate-optimistic");
    const pending = deferred<FakeFetchResponse>();
    let gets = 0;
    const fetchMock = vi.fn(() => {
      gets += 1;
      return pending.promise;
    });
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useSwrSuperfish<string>(path));
    await waitFor(() => expect(gets).toBe(1));
    act(() => {
      result.current.mutate("optimistic-value");
    });
    expect(result.current.data).toBe("optimistic-value");
    expect(peekSuperfishCache<string>(path)?.data).toBe("optimistic-value");

    // The pre-optimistic GET lands late; neither cache nor hook may revert.
    await act(async () => {
      pending.resolve(jsonResponse("late-pre-optimistic-read"));
      await Promise.resolve();
    });
    await act(async () => { await Promise.resolve(); });
    expect(peekSuperfishCache<string>(path)?.data).toBe("optimistic-value");
    expect(result.current.data).toBe("optimistic-value");
    expect(result.current.isValidating).toBe(false);
  });

  it("并发 refresh()/在途 GET 共享唯一网络请求（single-flight 去重）", async () => {
    const path = uniquePath("refresh");
    const pending = deferred<FakeFetchResponse>();
    let gets = 0;
    const fetchMock = vi.fn(() => {
      gets += 1;
      return pending.promise;
    });
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useSwrSuperfish<string>(path, { staleTimeMs: 60_000 }));
    await waitFor(() => expect(gets).toBe(1));
    let firstRefresh!: Promise<void>;
    let secondRefresh!: Promise<void>;
    act(() => {
      firstRefresh = result.current.refresh();
      secondRefresh = result.current.refresh();
    });
    expect(gets).toBe(1);
    await act(async () => {
      pending.resolve(jsonResponse("from-single-flight"));
      await Promise.all([firstRefresh, secondRefresh]);
    });
    expect(gets).toBe(1);
    expect(result.current.data).toBe("from-single-flight");
    expect(result.current.isLoading).toBe(false);
    expect(result.current.isValidating).toBe(false);
  });
});
