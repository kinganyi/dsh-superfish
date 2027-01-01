// @vitest-environment node
/**
 * Phase 1 FE-01/FE-02/FE-03 transport core regressions (`tests/sf-client-transport.test.ts`).
 *
 * Covers the shared low-level `requestSuperfishJson` core and its three adapters:
 *  - timeout, external abort, network failure, non-JSON, missing `data`, failed envelopes;
 *  - unchanged `FetchResult` shape / `TIMEOUT` / `ABORTED` / `NETWORK_UNREACHABLE` codes;
 *  - no automatic retry and no in-flight sharing for externally aborted reads;
 *  - `LibraryRequestError` / `RailRequestError` subclass + status/code preservation and
 *    rail write-after invalidation (success only);
 *  - stage-n1 single request path, tag-cache behavior and the 120s real-reprobe timeout copy.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fetchSuperfish,
  jsonRequestInit,
  requestSuperfishJson,
} from "../src/client/api.ts";
import { createLibraryClient, LibraryRequestError } from "../src/client/library-core/client.ts";
import { createRailClient, RailRequestError } from "../src/client/sidebar-rail/client.ts";
import { createStageN1Clients, type N1ConnectionRefreshReport } from "../src/client/stage-n1/api-client.ts";
import {
  clearSuperfishCache,
  clearSuperfishTagCache,
  peekSuperfishTaggedCache,
  writeSuperfishTaggedCache,
} from "../src/client/cache.ts";

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function abortError(): Error {
  return Object.assign(new Error("aborted"), { name: "AbortError" });
}

function hangingFetch(seen?: Array<{ url: string; init: RequestInit }>): typeof fetch {
  return vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    seen?.push({ url: String(input), init: init ?? {} });
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (!signal) return;
      if (signal.aborted) reject(abortError());
      else signal.addEventListener("abort", () => reject(abortError()), { once: true });
    });
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  clearSuperfishCache();
  clearSuperfishTagCache();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("requestSuperfishJson (shared low-level transport)", () => {
  it("issues exactly one no-store JSON request and unwraps data/meta", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(input), init: init ?? {} });
      return jsonResponse({
        ok: true,
        data: { hello: "world" },
        error: null,
        meta: { ts: "2026-12-30T01:00:00.000Z", durationMs: 42 },
      });
    }) as unknown as typeof fetch;
    vi.stubGlobal("fetch", fetchImpl);

    const result = await fetchSuperfish<{ hello: string }>("/projects?x=1", jsonRequestInit({ a: 1 }));
    expect(result).toEqual({
      ok: true,
      data: { hello: "world" },
      durationMs: 42,
      ts: "2026-12-30T01:00:00.000Z",
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("/superfish/api/projects?x=1");
    expect(seen[0]!.init.method).toBe("POST");
    expect(seen[0]!.init.cache).toBe("no-store");
    expect(seen[0]!.init.body).toBe(JSON.stringify({ a: 1 }));
    const headers = seen[0]!.init.headers as Record<string, string>;
    expect(headers.accept).toBe("application/json");
    expect(headers["content-type"]).toBe("application/json");
  });

  it("times out once at the explicit budget and maps to TIMEOUT without retry", async () => {
    vi.useFakeTimers();
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = hangingFetch(seen);
    const pending = requestSuperfishJson<{ ok: boolean }>("/slow", { fetchImpl, timeoutMs: 50 });
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(49);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;
    expect(result).toMatchObject({ ok: false, kind: "timeout", code: "TIMEOUT", message: "请求超时，请稍后重试" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(seen[0]!.init.cache).toBe("no-store");
    expect(seen[0]!.init.signal).toBeInstanceOf(AbortSignal);
    expect(seen[0]!.init.signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("fetchSuperfish keeps the FetchResult shape and TIMEOUT code", async () => {
    vi.useFakeTimers();
    const fetchMock = hangingFetch();
    vi.stubGlobal("fetch", fetchMock);
    const pending = fetchSuperfish<{ ok: boolean }>("/slow", { timeoutMs: 30 });
    await vi.advanceTimersByTimeAsync(30);
    await expect(pending).resolves.toEqual({ ok: false, code: "TIMEOUT", message: "请求超时，请稍后重试" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("maps an external abort to ABORTED (also when the signal is already aborted)", async () => {
    const fetchImpl = hangingFetch();
    const controller = new AbortController();
    const pending = requestSuperfishJson("/cancelled", {
      fetchImpl,
      timeoutMs: 10_000,
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).resolves.toMatchObject({
      ok: false,
      kind: "aborted",
      code: "ABORTED",
      message: "请求已取消",
    });

    controller.abort();
    const preAborted = await requestSuperfishJson("/cancelled-before-start", {
      fetchImpl,
      timeoutMs: 10_000,
      signal: controller.signal,
    });
    expect(preAborted).toMatchObject({ ok: false, kind: "aborted", code: "ABORTED" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    vi.stubGlobal("fetch", fetchImpl);
    const result = await fetchSuperfish("/cancelled-again", { signal: controller.signal });
    expect(result).toEqual({ ok: false, code: "ABORTED", message: "请求已取消" });
  });

  it("normalizes a non-JSON body into HTTP_<status> + invalid_json", async () => {
    const fetchImpl = vi.fn(async () => new Response("<html>bad gateway</html>", { status: 502 })) as unknown as typeof fetch;
    const result = await requestSuperfishJson("/broken", { fetchImpl, timeoutMs: 100 });
    expect(result).toEqual({
      ok: false,
      kind: "invalid_json",
      code: "HTTP_502",
      message: "服务返回格式异常（HTTP 502）",
      status: 502,
      cause: expect.anything(),
    });
    vi.stubGlobal("fetch", fetchImpl);
    await expect(fetchSuperfish("/broken")).resolves.toEqual({
      ok: false,
      code: "HTTP_502",
      message: "服务返回格式异常（HTTP 502）",
    });
  });

  it("flags missing data and safely handles null / primitive JSON envelopes", async () => {
    const missing = vi.fn(async () => jsonResponse({ ok: true })) as unknown as typeof fetch;
    const missingResult = await requestSuperfishJson("/missing", { fetchImpl: missing, timeoutMs: 100 });
    expect(missingResult).toMatchObject({
      ok: false,
      kind: "envelope",
      code: "HTTP_200",
      message: "请求失败（HTTP 200）",
      status: 200,
      missingData: true,
    });
    vi.stubGlobal("fetch", missing);
    await expect(fetchSuperfish("/missing")).resolves.toEqual({
      ok: false,
      code: "HTTP_200",
      message: "请求失败（HTTP 200）",
    });

    for (const body of ["null", "42", "\"plain\""]) {
      const fetchImpl = vi.fn(async () => new Response(body, { status: 200 })) as unknown as typeof fetch;
      const result = await requestSuperfishJson("/odd-envelope", { fetchImpl, timeoutMs: 100 });
      expect(result).toMatchObject({
        ok: false,
        kind: "envelope",
        code: "HTTP_200",
        message: "请求失败（HTTP 200）",
        status: 200,
        missingData: false,
      });
    }
  });

  it("passes a failed envelope's code/message/detailData through to FetchResult", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({
      ok: false,
      data: { reason: "stale-version" },
      error: { code: "CONFLICT", message: "版本冲突" },
    }, 409)) as unknown as typeof fetch;
    vi.stubGlobal("fetch", fetchImpl);
    await expect(fetchSuperfish("/conflict")).resolves.toEqual({
      ok: false,
      code: "CONFLICT",
      message: "版本冲突",
      detailData: { reason: "stale-version" },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("returns NETWORK_UNREACHABLE once and never retries", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("offline");
    }) as unknown as typeof fetch;
    const result = await requestSuperfishJson("/offline", { fetchImpl, timeoutMs: 100 });
    expect(result).toMatchObject({
      ok: false,
      kind: "network",
      code: "NETWORK_UNREACHABLE",
      message: "无法连接本地服务，请确认 DSH 正在运行",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    vi.stubGlobal("fetch", fetchImpl);
    await expect(fetchSuperfish("/offline")).resolves.toEqual({
      ok: false,
      code: "NETWORK_UNREACHABLE",
      message: "无法连接本地服务，请确认 DSH 正在运行",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("does not share an in-flight read that carries an external abort signal", async () => {
    const calls: Array<{ resolve: (response: Response) => void; signal: AbortSignal | null }> = [];
    const withReject = vi.fn((input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
      const signal = init?.signal ?? null;
      calls.push({ resolve, signal });
      signal?.addEventListener("abort", () => reject(abortError()), { once: true });
    }));
    vi.stubGlobal("fetch", withReject);

    const controller = new AbortController();
    const cancelled = fetchSuperfish<{ value: string }>("/dedupe-external", { signal: controller.signal });
    const shared = fetchSuperfish<{ value: string }>("/dedupe-external");
    expect(withReject).toHaveBeenCalledTimes(2);
    expect(calls[0]!.signal).not.toBe(calls[1]!.signal);

    controller.abort();
    await expect(cancelled).resolves.toEqual({ ok: false, code: "ABORTED", message: "请求已取消" });
    expect(calls[1]!.signal?.aborted).toBe(false);
    calls[1]!.resolve(jsonResponse({
      ok: true,
      data: { value: "shared" },
      error: null,
      meta: { ts: "TS", durationMs: 3 },
    }));
    await expect(shared).resolves.toEqual({ ok: true, data: { value: "shared" }, durationMs: 3, ts: "TS" });
  });
});

describe("library-core client adapter", () => {
  it("preserves LibraryRequestError status/code and trims the server message", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({
      ok: false,
      data: null,
      error: { code: "LIB_CONFLICT", message: "  资料正在被修改  " },
    }, 409)) as unknown as typeof fetch;
    const client = createLibraryClient({ fetchImpl });
    const error = await client.snapshot().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LibraryRequestError);
    expect(error).toMatchObject({
      name: "LibraryRequestError",
      message: "资料正在被修改",
      status: 409,
      code: "LIB_CONFLICT",
    });
  });

  it("maps transport/protocol failures onto the original library wording", async () => {
    vi.useFakeTimers();
    const hanging = createLibraryClient({ fetchImpl: hangingFetch(), timeoutMs: 20 });
    const timeoutPending = hanging.snapshot().catch((caught: unknown) => caught);
    await vi.advanceTimersByTimeAsync(20);
    const timeoutError = await timeoutPending;
    expect(timeoutError).toBeInstanceOf(LibraryRequestError);
    expect(timeoutError).toMatchObject({ message: "请求超时，请稍后重试" });
    vi.useRealTimers();

    const network = createLibraryClient({
      fetchImpl: vi.fn(async () => {
        throw new TypeError("offline");
      }) as unknown as typeof fetch,
    });
    await expect(network.snapshot()).rejects.toMatchObject({
      name: "LibraryRequestError",
      message: "无法连接服务，请检查网络后重试",
    });

    const invalidJson = createLibraryClient({
      fetchImpl: vi.fn(async () => new Response("not json", { status: 500 })) as unknown as typeof fetch,
    });
    await expect(invalidJson.snapshot()).rejects.toMatchObject({
      name: "LibraryRequestError",
      message: "服务返回的内容无法解析（HTTP 500）",
      status: 500,
    });

    const missingData = createLibraryClient({
      fetchImpl: vi.fn(async () => jsonResponse({ ok: true, error: null })) as unknown as typeof fetch,
    });
    await expect(missingData.snapshot()).rejects.toMatchObject({
      name: "LibraryRequestError",
      message: "服务响应缺少数据，请重试",
      status: 200,
    });
  });

  it("sends the original URL/headers/body and returns payload.data", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(input), init: init ?? {} });
      return jsonResponse({ ok: true, data: { saved: true, id: "lib-1" }, error: null });
    }) as unknown as typeof fetch;
    const client = createLibraryClient({ fetchImpl, apiBaseUrl: "/custom/api/" });
    await expect(client.mutate({ kind: "note" } as never)).resolves.toEqual({ saved: true, id: "lib-1" });
    expect(seen[0]!.url).toBe("/custom/api/library");
    expect(seen[0]!.init.method).toBe("POST");
    expect(seen[0]!.init.body).toBe(JSON.stringify({ kind: "note" }));
    expect(seen[0]!.init.cache).toBe("no-store");
    const headers = seen[0]!.init.headers as Record<string, string>;
    expect(headers["Content-Type"]).toBe("application/json");
  });
});

describe("sidebar-rail client adapter", () => {
  it("preserves RailRequestError status/code and invalidates caches only after a successful write", async () => {
    writeSuperfishTaggedCache("rail:test:notes", ["cached"], ["rail"], 60_000);
    const failFetch = vi.fn(async () => jsonResponse({
      ok: false,
      data: null,
      error: { code: "RAIL_NOTE_CONFLICT", message: "便签已在别处更新" },
    }, 409)) as unknown as typeof fetch;
    const failing = createRailClient({ fetchImpl: failFetch });
    const error = await failing.createNote({ sessionUid: "s1", title: "t", body: "b" } as never)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RailRequestError);
    expect(error).toMatchObject({
      name: "RailRequestError",
      message: "便签已在别处更新",
      status: 409,
      code: "RAIL_NOTE_CONFLICT",
    });
    expect(peekSuperfishTaggedCache("rail:test:notes")).toBeDefined();
    expect(failFetch).toHaveBeenCalledTimes(1);

    const okFetch = vi.fn(async () => jsonResponse({
      ok: true,
      data: { note: { noteId: "n1", title: "t" } },
      error: null,
    })) as unknown as typeof fetch;
    const okClient = createRailClient({ fetchImpl: okFetch });
    await expect(okClient.createNote({ sessionUid: "s1", title: "t", body: "b" } as never))
      .resolves.toMatchObject({ noteId: "n1" });
    expect(peekSuperfishTaggedCache("rail:test:notes")).toBeUndefined();
    const [url, init] = (okFetch as unknown as { mock: { calls: Array<[string, RequestInit]> } }).mock.calls[0]!;
    expect(url).toBe("/superfish/api/n1/rail/notes");
    expect(init.method).toBe("POST");
    expect(init.cache).toBe("no-store");
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
  });

  it("keeps rail network/invalid-JSON/missing-data wording through the shared transport", async () => {
    const network = createRailClient({
      fetchImpl: vi.fn(async () => {
        throw new TypeError("offline");
      }) as unknown as typeof fetch,
    });
    await expect(network.getContext("s1")).rejects.toMatchObject({
      name: "RailRequestError",
      message: "无法连接服务，请检查网络后重试",
    });

    const invalidJson = createRailClient({
      fetchImpl: vi.fn(async () => new Response("not json", { status: 503 })) as unknown as typeof fetch,
    });
    await expect(invalidJson.getContext("s1")).rejects.toMatchObject({
      name: "RailRequestError",
      message: "服务返回的内容无法解析（HTTP 503）",
      status: 503,
    });

    const missingData = createRailClient({
      fetchImpl: vi.fn(async () => jsonResponse({ ok: true, error: null })) as unknown as typeof fetch,
    });
    await expect(missingData.getContext("s1")).rejects.toMatchObject({
      name: "RailRequestError",
      message: "服务响应缺少数据，请重试",
      status: 200,
    });
  });

  it("readApiData keeps accepting ok:true envelopes without data for session discovery", async () => {
    const { findRailSessionUidByHostSession } = await import("../src/client/sidebar-rail/client.ts");
    const fakeFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/n1/projects")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, data: [{ id: "p1" }], error: null }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    });
    await expect(findRailSessionUidByHostSession("h", { fetchImpl: fakeFetch as unknown as typeof fetch }))
      .resolves.toBeNull();
  });
});

describe("stage-n1 client single request path", () => {
  it("uses the shared transport and keeps n1 error wording (no retry, no cache on failure)", async () => {
    const responses: Response[] = [
      jsonResponse({ ok: false, error: { message: "参数错误" } }, 200),
      new Response("not json", { status: 502 }),
      jsonResponse({ ok: true }, 200),
      jsonResponse({ ok: true, data: [{ id: "graph" }], error: null }, 200),
    ];
    let index = 0;
    const fetchMock = vi.fn(async () => responses[index++]!);
    const { knowledgeClient } = createStageN1Clients({ fetchImpl: fetchMock as unknown as typeof fetch });

    await expect(knowledgeClient.getKnowledgeGraph()).rejects.toThrow("请求失败：参数错误");
    await expect(knowledgeClient.getKnowledgeGraph()).rejects.toThrow("服务返回的内容无法解析（HTTP 502）");
    await expect(knowledgeClient.getKnowledgeGraph()).rejects.toThrow("服务响应缺少数据，请重试");
    await expect(knowledgeClient.getKnowledgeGraph()).resolves.toEqual([{ id: "graph" }]);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/superfish/api/n1/knowledge/graph");
    expect(init.cache).toBe("no-store");
    expect(new Headers(init.headers).get("content-type")).toBeNull();
  });

  it("uses the 120s real-reprobe budget and its own timeout copy only for root requests", async () => {
    vi.useFakeTimers();
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const hanging = hangingFetch(seen);
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/n1/executor-catalog")) {
        return jsonResponse({
          ok: true,
          data: [{ group: "device", deviceId: "dev-1", label: "工位甲", online: true, executors: [] }],
          error: null,
        });
      }
      if (url.endsWith("/stations/dev-1/probe")) return hanging(input, init);
      if (url.endsWith("/executors")) return jsonResponse({ ok: true, data: [], error: null });
      throw new Error(`unexpected ${url}`);
    });
    const { projectClient } = createStageN1Clients({ fetchImpl: fetchMock as unknown as typeof fetch });
    const refresher = (projectClient as unknown as {
      refreshExecutorConnections: () => Promise<N1ConnectionRefreshReport>;
    }).refreshExecutorConnections;
    const pending = refresher.call(projectClient);
    let settled = false;
    void pending.then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(119_999);
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const report = await pending;
    expect(report.devices).toEqual([
      {
        deviceId: "dev-1",
        label: "工位甲",
        ready: false,
        status: "error",
        detail: "重新探测超时，已停止等待；请前往设备设置查看或稍后重试",
      },
    ]);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("/superfish/api/stations/dev-1/probe");
    expect(seen[0]!.init.signal?.aborted).toBe(true);
    expect(seen[0]!.init.cache).toBe("no-store");
  });
});
