/**
 * Agent Link device probe timeout budget regression (`tests/agent-link-probe-budget.test.ts`).
 *
 * Exercises the real `probeLinkDevice` -> `fetchSuperfish` path against a synthetic
 * `globalThis.fetch` that honors AbortSignal and is driven by Vitest fake timers. No network,
 * browser, application process, account, database or credential is touched.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { probeLinkDevice, sendSessionBridgeTask } from "../src/client/agent-link/api.ts";
import { fetchSuperfish, jsonRequestInit } from "../src/client/api.ts";
import {
  SUPERFISH_AGENT_LINK_PROBE_TIMEOUT_MS,
  SUPERFISH_AGENT_LINK_SESSION_BRIDGE_SEND_TIMEOUT_MS,
  SUPERFISH_DEFAULT_TIMEOUT_MS,
  SUPERFISH_LONG_TIMEOUT_MS,
  SUPERFISH_STATION_PROBE_TIMEOUT_MS,
  clearSuperfishCache,
  peekSuperfishCache,
  resolveSuperfishTimeoutMs,
  superfishInflightKeys,
  writeSuperfishCache,
} from "../src/client/cache.ts";

const TS = "2026-12-28T16:00:00.000Z";
const PROBE_PATH = "/agent-links/probe";
const SLOW_SUCCESS_MS = 20_000;
const TIMEOUT_RESULT = { ok: false, code: "TIMEOUT", message: "请求超时，请稍后重试" } as const;

const CATALOG = {
  devices: [{ deviceId: "local", label: "本机", online: true }],
  entries: [],
  directReady: false,
  commandReady: false,
} as const;

interface SyntheticCall {
  readonly url: string;
  readonly init: RequestInit;
}

function envelope(data: unknown, durationMs: number): unknown {
  return { ok: true, data, error: null, meta: { ts: TS, durationMs } };
}

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function abortError(): Error {
  const error = new Error("synthetic fetch aborted");
  error.name = "AbortError";
  return error;
}

/** Deferred synthetic fetch that never resolves on its own; timeout must abort it. */
function hangingFetch(seen: SyntheticCall[]): ReturnType<typeof vi.fn> {
  return vi.fn((input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), init: init ?? {} });
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(abortError()), { once: true });
    });
  });
}

/** Synthetic fetch that answers after `delayMs` (fake clock) unless aborted first. */
function delayedFetch(
  delayMs: number,
  seen: SyntheticCall[],
  data: unknown = CATALOG,
): ReturnType<typeof vi.fn> {
  return vi.fn((input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), init: init ?? {} });
    return new Promise<Response>((resolve, reject) => {
      const responseTimer = setTimeout(() => resolve(jsonResponse(envelope(data, delayMs))), delayMs);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(responseTimer);
        reject(abortError());
      }, { once: true });
    });
  });
}

beforeEach(() => {
  clearSuperfishCache();
  vi.useFakeTimers();
  vi.setSystemTime(new Date(TS));
});

afterEach(() => {
  clearSuperfishCache();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Agent Link probe timeout policy", () => {
  it("uses the dedicated finite budget only for the exact /agent-links/probe pathname, query included", () => {
    expect(SUPERFISH_AGENT_LINK_PROBE_TIMEOUT_MS).toBe(480_000);
    expect(Number.isFinite(SUPERFISH_AGENT_LINK_PROBE_TIMEOUT_MS)).toBe(true);
    expect(SUPERFISH_AGENT_LINK_PROBE_TIMEOUT_MS).toBeGreaterThan(SUPERFISH_LONG_TIMEOUT_MS);

    expect(resolveSuperfishTimeoutMs(PROBE_PATH)).toBe(SUPERFISH_AGENT_LINK_PROBE_TIMEOUT_MS);
    expect(resolveSuperfishTimeoutMs(`${PROBE_PATH}?deviceId=local&sessionUid=sess%201`)).toBe(
      SUPERFISH_AGENT_LINK_PROBE_TIMEOUT_MS,
    );
    expect(resolveSuperfishTimeoutMs(`${PROBE_PATH}?`)).toBe(SUPERFISH_AGENT_LINK_PROBE_TIMEOUT_MS);

    const ordinaryPaths = [
      "/agent-links/catalog?deviceId=local",
      "/agent-links/binding?sessionUid=sess-1",
      "/agent-links/targets",
      "/agent-links/observe",
      "/agent-links/bind",
      "/agent-links/unbind",
      "/agent-links/clear",
      "/agent-links/probe-extra",
      "/agent-links/probes",
      "/agent-links/probe-status",
      "/agent-links/probe/",
      "/agent-links/probe/extra",
      "/agent-links/probe/extra?x=1",
      "/prefix/agent-links/probe",
      "agent-links/probe",
    ];
    for (const path of ordinaryPaths) {
      expect(resolveSuperfishTimeoutMs(path), path).toBe(SUPERFISH_DEFAULT_TIMEOUT_MS);
    }

    // Existing dedicated and long-running rules are not disturbed.
    expect(resolveSuperfishTimeoutMs("/stations/dev-1/probe")).toBe(SUPERFISH_STATION_PROBE_TIMEOUT_MS);
    expect(resolveSuperfishTimeoutMs("/stations/dev-1/initialize")).toBe(420_000);
    expect(resolveSuperfishTimeoutMs("/stations/dev-1/poll")).toBe(300_000);
    expect(resolveSuperfishTimeoutMs("/executors/ex-1/probe")).toBe(SUPERFISH_LONG_TIMEOUT_MS);
    expect(resolveSuperfishTimeoutMs("/backup/run")).toBe(SUPERFISH_LONG_TIMEOUT_MS);
    expect(resolveSuperfishTimeoutMs("/doctor?verifyChain=1")).toBe(SUPERFISH_LONG_TIMEOUT_MS);
    expect(resolveSuperfishTimeoutMs("/settings/theme")).toBe(SUPERFISH_DEFAULT_TIMEOUT_MS);
  });

  it("keeps explicit timeout overrides authoritative on the probe and every other path", () => {
    expect(resolveSuperfishTimeoutMs(PROBE_PATH, 9_000)).toBe(9_000);
    expect(resolveSuperfishTimeoutMs(`${PROBE_PATH}?deviceId=local`, 900_000)).toBe(900_000);
    expect(resolveSuperfishTimeoutMs(PROBE_PATH, 12.9)).toBe(12);
    expect(resolveSuperfishTimeoutMs("/agent-links/catalog", 30_000)).toBe(30_000);
    for (const invalid of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(resolveSuperfishTimeoutMs(PROBE_PATH, invalid)).toBe(SUPERFISH_AGENT_LINK_PROBE_TIMEOUT_MS);
      expect(resolveSuperfishTimeoutMs("/agent-links/catalog", invalid)).toBe(SUPERFISH_DEFAULT_TIMEOUT_MS);
    }
  });

  it("uses the dedicated 210s budget only for the exact /agent-links/session-bridge-send pathname", () => {
    expect(SUPERFISH_AGENT_LINK_SESSION_BRIDGE_SEND_TIMEOUT_MS).toBe(210_000);
    expect(SUPERFISH_AGENT_LINK_SESSION_BRIDGE_SEND_TIMEOUT_MS).toBeGreaterThan(180_000);
    expect(SUPERFISH_AGENT_LINK_SESSION_BRIDGE_SEND_TIMEOUT_MS).toBeGreaterThan(SUPERFISH_LONG_TIMEOUT_MS);
    expect(SUPERFISH_AGENT_LINK_SESSION_BRIDGE_SEND_TIMEOUT_MS).not.toBe(SUPERFISH_AGENT_LINK_PROBE_TIMEOUT_MS);

    const sendPath = "/agent-links/session-bridge-send";
    expect(resolveSuperfishTimeoutMs(sendPath)).toBe(SUPERFISH_AGENT_LINK_SESSION_BRIDGE_SEND_TIMEOUT_MS);
    expect(resolveSuperfishTimeoutMs(`${sendPath}?deviceId=local&app=zcode`)).toBe(
      SUPERFISH_AGENT_LINK_SESSION_BRIDGE_SEND_TIMEOUT_MS,
    );
    expect(resolveSuperfishTimeoutMs(`${sendPath}?`)).toBe(SUPERFISH_AGENT_LINK_SESSION_BRIDGE_SEND_TIMEOUT_MS);
    // Merely similar paths keep the ordinary interactive budget.
    for (const path of [
      "/agent-links/session-bridge-send-extra",
      "/agent-links/session-bridge-send/extra",
      "/agent-links/session-bridge-send/",
      "/agent-links/catalog",
      "/agent-links/catalog?deviceId=local",
      "/agent-links/session-bridge-guide",
      "/agent-links/session-bridge-status",
      "/agent-links/session-bridge-reset",
      "/prefix/agent-links/session-bridge-send",
      "agent-links/session-bridge-send",
    ]) {
      expect(resolveSuperfishTimeoutMs(path), path).toBe(SUPERFISH_DEFAULT_TIMEOUT_MS);
    }

    // Explicit overrides still win, and invalid values fall back to the path budget.
    expect(resolveSuperfishTimeoutMs(sendPath, 9_000)).toBe(9_000);
    expect(resolveSuperfishTimeoutMs(`${sendPath}?deviceId=local`, 900_000)).toBe(900_000);
    expect(resolveSuperfishTimeoutMs(sendPath, 12.9)).toBe(12);
    for (const invalid of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(resolveSuperfishTimeoutMs(sendPath, invalid)).toBe(SUPERFISH_AGENT_LINK_SESSION_BRIDGE_SEND_TIMEOUT_MS);
    }

    // Existing budgets are untouched.
    expect(resolveSuperfishTimeoutMs(PROBE_PATH)).toBe(SUPERFISH_AGENT_LINK_PROBE_TIMEOUT_MS);
    expect(resolveSuperfishTimeoutMs("/stations/dev-1/probe")).toBe(SUPERFISH_STATION_PROBE_TIMEOUT_MS);
    expect(resolveSuperfishTimeoutMs("/backup/run")).toBe(SUPERFISH_LONG_TIMEOUT_MS);
    expect(resolveSuperfishTimeoutMs("/settings/theme")).toBe(SUPERFISH_DEFAULT_TIMEOUT_MS);
  });
});

describe("sendSessionBridgeTask through the real fetchSuperfish transport on a controlled clock", () => {
  it("stays pending past 12s and 20s and aborts once with TIMEOUT only at the 210s ceiling", async () => {
    const seen: SyntheticCall[] = [];
    const fetchMock = hangingFetch(seen);
    vi.stubGlobal("fetch", fetchMock);

    const pending = sendSessionBridgeTask({
      sessionUid: "sess-1",
      app: "zcode",
      deviceId: "local",
      requestId: "req-send-budget-1",
      text: "需要目标会话真实回复的长任务",
    });
    let settled = false;
    void pending.then(() => {
      settled = true;
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("/superfish/api/agent-links/session-bridge-send");
    expect(seen[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(seen[0]!.init.body))).toEqual({
      sessionUid: "sess-1",
      app: "zcode",
      deviceId: "local",
      requestId: "req-send-budget-1",
      text: "需要目标会话真实回复的长任务",
    });
    const signal = seen[0]!.init.signal;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal!.aborted).toBe(false);

    // The old 12s interactive default and the 20s mark must not abort the send.
    await vi.advanceTimersByTimeAsync(SUPERFISH_DEFAULT_TIMEOUT_MS);
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(signal!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(8_000);
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(signal!.aborted).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // One millisecond before the ceiling the request is still alive.
    await vi.advanceTimersByTimeAsync(SUPERFISH_AGENT_LINK_SESSION_BRIDGE_SEND_TIMEOUT_MS - 20_000 - 1);
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(signal!.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;
    expect(result).toEqual(TIMEOUT_RESULT);
    expect(settled).toBe(true);
    expect(signal!.aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(superfishInflightKeys()).not.toContain("/agent-links/session-bridge-send");

    // No automatic resend after the timeout.
    await vi.advanceTimersByTimeAsync(SUPERFISH_AGENT_LINK_SESSION_BRIDGE_SEND_TIMEOUT_MS * 2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("probeLinkDevice through the real fetchSuperfish transport on a controlled clock", () => {
  it("waits past the old 12s default for a slow probe and succeeds with exactly one request", async () => {
    const seen: SyntheticCall[] = [];
    const fetchMock = delayedFetch(SLOW_SUCCESS_MS, seen);
    vi.stubGlobal("fetch", fetchMock);

    const pending = probeLinkDevice({ deviceId: "local" });
    let settled = false;
    void pending.then(() => {
      settled = true;
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("/superfish/api/agent-links/probe");
    expect(seen[0]!.init.method).toBe("POST");
    expect(seen[0]!.init.cache).toBe("no-store");
    expect(JSON.parse(String(seen[0]!.init.body))).toEqual({ deviceId: "local" });
    const signal = seen[0]!.init.signal;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal!.aborted).toBe(false);

    // Past the previous 12s ceiling the probe is still waiting and its signal is untouched.
    await vi.advanceTimersByTimeAsync(SUPERFISH_DEFAULT_TIMEOUT_MS);
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(signal!.aborted).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(SLOW_SUCCESS_MS - SUPERFISH_DEFAULT_TIMEOUT_MS);
    const result = await pending;
    expect(result).toEqual({ ok: true, data: CATALOG, durationMs: SLOW_SUCCESS_MS, ts: TS });
    expect(settled).toBe(true);
    expect(signal!.aborted).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // No automatic resend after a successful slow response either.
    await vi.advanceTimersByTimeAsync(SUPERFISH_AGENT_LINK_PROBE_TIMEOUT_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("applies the probe budget when the same path carries a query string", async () => {
    const seen: SyntheticCall[] = [];
    const fetchMock = delayedFetch(SLOW_SUCCESS_MS, seen, { accepted: true });
    vi.stubGlobal("fetch", fetchMock);

    const pending = fetchSuperfish<{ readonly accepted: boolean }>(
      `${PROBE_PATH}?deviceId=local&sessionUid=sess-1`,
      jsonRequestInit({ deviceId: "local" }),
    );
    await vi.advanceTimersByTimeAsync(SUPERFISH_DEFAULT_TIMEOUT_MS);
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(SLOW_SUCCESS_MS - SUPERFISH_DEFAULT_TIMEOUT_MS);
    expect(await pending).toEqual({
      ok: true,
      data: { accepted: true },
      durationMs: SLOW_SUCCESS_MS,
      ts: TS,
    });
    expect(seen[0]!.url).toBe("/superfish/api/agent-links/probe?deviceId=local&sessionUid=sess-1");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("fails once with a visible TIMEOUT at the new ceiling and never retries", async () => {
    const seen: SyntheticCall[] = [];
    const fetchMock = hangingFetch(seen);
    vi.stubGlobal("fetch", fetchMock);

    const pending = probeLinkDevice({ deviceId: "local", sessionUid: "sess-1" });
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    const signal = seen[0]!.init.signal!;

    await vi.advanceTimersByTimeAsync(SUPERFISH_AGENT_LINK_PROBE_TIMEOUT_MS - 1);
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(signal.aborted).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;
    expect(result).toEqual(TIMEOUT_RESULT);
    expect(signal.aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(superfishInflightKeys()).not.toContain(PROBE_PATH);
    expect(JSON.parse(String(seen[0]!.init.body))).toEqual({ deviceId: "local", sessionUid: "sess-1" });

    // Advancing far past the deadline cannot schedule a resend.
    await vi.advanceTimersByTimeAsync(SUPERFISH_AGENT_LINK_PROBE_TIMEOUT_MS * 2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("surfaces a transport rejection as a visible error without retrying", async () => {
    const fetchMock = vi.fn(() => Promise.reject(new TypeError("synthetic connection failure")));
    vi.stubGlobal("fetch", fetchMock);

    const result = await probeLinkDevice({ deviceId: "local" });
    expect(result).toEqual({
      ok: false,
      code: "NETWORK_UNREACHABLE",
      message: "无法连接本地服务，请确认 DSH 正在运行",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(SUPERFISH_AGENT_LINK_PROBE_TIMEOUT_MS * 2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("returns an explicit server error rejection verbatim instead of TIMEOUT and without retrying", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({
      ok: false,
      data: null,
      error: { code: "AGENT_LINK_FAILED", message: "智能体接入操作失败，请稍后重试。" },
      meta: { ts: TS, durationMs: 5 },
    }, 500));
    vi.stubGlobal("fetch", fetchMock);

    const result = await probeLinkDevice({ deviceId: "local" });
    expect(result).toEqual({
      ok: false,
      code: "AGENT_LINK_FAILED",
      message: "智能体接入操作失败，请稍后重试。",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(SUPERFISH_AGENT_LINK_PROBE_TIMEOUT_MS * 2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("honors an explicit timeout on the probe path instead of the new default", async () => {
    const seen: SyntheticCall[] = [];
    const fetchMock = hangingFetch(seen);
    vi.stubGlobal("fetch", fetchMock);

    const pending = fetchSuperfish(PROBE_PATH, {
      ...jsonRequestInit({ deviceId: "local" }),
      timeoutMs: 7_000,
    });
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    const signal = seen[0]!.init.signal!;

    await vi.advanceTimersByTimeAsync(6_999);
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(signal.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual(TIMEOUT_RESULT);
    expect(signal.aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(SUPERFISH_AGENT_LINK_PROBE_TIMEOUT_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps ordinary and similarly-prefixed paths on their 12s budget while a probe waits longer", async () => {
    const calls = new Map<string, number>();
    const signals = new Map<string, AbortSignal | undefined>();
    const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.set(url, (calls.get(url) ?? 0) + 1);
      signals.set(url, init?.signal ?? undefined);
      return new Promise<Response>((resolve, reject) => {
        if (url === "/superfish/api/agent-links/probe") {
          const responseTimer = setTimeout(
            () => resolve(jsonResponse(envelope(CATALOG, SLOW_SUCCESS_MS))),
            SLOW_SUCCESS_MS,
          );
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(responseTimer);
            reject(abortError());
          }, { once: true });
          return;
        }
        init?.signal?.addEventListener("abort", () => reject(abortError()), { once: true });
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const probe = probeLinkDevice({ deviceId: "local" });
    const catalog = fetchSuperfish("/agent-links/catalog?deviceId=local");
    const similar = fetchSuperfish("/agent-links/probe-extra", { method: "POST", body: "{}" });
    await vi.advanceTimersByTimeAsync(SUPERFISH_DEFAULT_TIMEOUT_MS);

    expect(await catalog).toEqual(TIMEOUT_RESULT);
    expect(await similar).toEqual(TIMEOUT_RESULT);
    expect(signals.get("/superfish/api/agent-links/probe")?.aborted).toBe(false);
    expect(signals.get("/superfish/api/agent-links/catalog?deviceId=local")?.aborted).toBe(true);
    expect(signals.get("/superfish/api/agent-links/probe-extra")?.aborted).toBe(true);
    expect(calls.get("/superfish/api/agent-links/probe")).toBe(1);
    expect(calls.get("/superfish/api/agent-links/catalog?deviceId=local")).toBe(1);
    expect(calls.get("/superfish/api/agent-links/probe-extra")).toBe(1);

    let probeSettled = false;
    void probe.then(() => {
      probeSettled = true;
    });
    await Promise.resolve();
    expect(probeSettled).toBe(false);

    await vi.advanceTimersByTimeAsync(SLOW_SUCCESS_MS - SUPERFISH_DEFAULT_TIMEOUT_MS);
    expect(await probe).toEqual({ ok: true, data: CATALOG, durationMs: SLOW_SUCCESS_MS, ts: TS });
    expect(calls.get("/superfish/api/agent-links/probe")).toBe(1);

    await vi.advanceTimersByTimeAsync(SUPERFISH_AGENT_LINK_PROBE_TIMEOUT_MS);
    expect(calls.get("/superfish/api/agent-links/probe")).toBe(1);
    expect(calls.get("/superfish/api/agent-links/catalog?deviceId=local")).toBe(1);
    expect(calls.get("/superfish/api/agent-links/probe-extra")).toBe(1);
  });

  it("aborts only the timed-out probe, keeps another request alive, leaves cached siblings intact, and gives the next probe a fresh budget", async () => {
    const cacheKey = "/agent-links/catalog?deviceId=local";
    writeSuperfishCache(cacheKey, {
      data: { marker: "other-request" },
      ts: TS,
      fetchedAt: Date.now(),
      durationMs: 1,
    });

    let probeCalls = 0;
    let probeSignal: AbortSignal | undefined;
    let healthSignal: AbortSignal | undefined;
    let resolveHealth: ((response: Response) => void) | undefined;
    const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      if (String(input) === "/superfish/api/health") {
        healthSignal = init?.signal ?? undefined;
        return new Promise<Response>((resolve, reject) => {
          resolveHealth = resolve;
          init?.signal?.addEventListener("abort", () => reject(abortError()), { once: true });
        });
      }
      probeCalls += 1;
      probeSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(abortError()), { once: true });
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const longOtherBudget = SUPERFISH_AGENT_LINK_PROBE_TIMEOUT_MS + 60_000;
    const probe = probeLinkDevice({ deviceId: "local" });
    const health = fetchSuperfish<{ readonly ok: boolean }>("/health", { timeoutMs: longOtherBudget });

    await vi.advanceTimersByTimeAsync(SUPERFISH_AGENT_LINK_PROBE_TIMEOUT_MS);
    expect(await probe).toEqual(TIMEOUT_RESULT);
    expect(probeSignal?.aborted).toBe(true);
    expect(probeCalls).toBe(1);
    expect(healthSignal).toBeInstanceOf(AbortSignal);
    expect(healthSignal!.aborted).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(peekSuperfishCache(cacheKey)?.data).toEqual({ marker: "other-request" });

    resolveHealth?.(jsonResponse(envelope({ ok: true }, 5)));
    expect(await health).toEqual({ ok: true, data: { ok: true }, durationMs: 5, ts: TS });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(probeCalls).toBe(1);
    expect(peekSuperfishCache(cacheKey)?.data).toEqual({ marker: "other-request" });

    // A second explicit probe starts with its own fresh deadline and still succeeds slowly.
    const secondSignals: Array<AbortSignal | undefined> = [];
    const secondSeen: SyntheticCall[] = [];
    const secondFetch = delayedFetch(SLOW_SUCCESS_MS, secondSeen);
    const wrappedSecondFetch = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      secondSignals.push(init?.signal ?? undefined);
      return (secondFetch as unknown as (i: string | URL | Request, init?: RequestInit) => Promise<Response>)(input, init);
    });
    vi.stubGlobal("fetch", wrappedSecondFetch);

    const secondProbe = probeLinkDevice({ deviceId: "local" });
    await vi.advanceTimersByTimeAsync(SLOW_SUCCESS_MS);
    expect(await secondProbe).toEqual({ ok: true, data: CATALOG, durationMs: SLOW_SUCCESS_MS, ts: TS });
    expect(wrappedSecondFetch).toHaveBeenCalledTimes(1);
    expect(secondSignals[0]?.aborted).toBe(false);
  });
});
