import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createSyncChannel,
  normalizeSyncEventsResponse,
  type SyncChannel,
  type SyncEvent,
  type SyncChannelDeps,
} from "../src/client/sync/SyncChannel.ts";
import { getSyncChannel, registerSyncChannel, resetSyncChannelForTests } from "../src/client/sync/index.ts";

const channels: SyncChannel[] = [];

function track(channel: SyncChannel): SyncChannel {
  channels.push(channel);
  return channel;
}

afterEach(() => {
  for (const channel of channels.splice(0)) channel.stop();
  resetSyncChannelForTests();
});

function jsonResponse(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("waitUntil timeout");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

describe("SyncChannel · 游标推进 / 分发 / 缓存桥接", () => {
  it("首次基线 waitMs=0 → cursor=5 起长轮询 → 收到事件按 topic 分发并调 N3 缓存失效", async () => {
    const calls: string[] = [];
    let step = 0;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      calls.push(String(input));
      step += 1;
      if (step === 1) return jsonResponse({ ok: true, data: { cursor: 5, events: [] } });
      if (step === 2) {
        return jsonResponse({
          ok: true,
          data: {
            cursor: 7,
            events: [
              { seq: 6, topic: "knowledge.changed", resourceKey: "doc:1", at: "2026-01-01T00:00:00.000Z" },
              { seq: 7, topic: "inbox.changed", at: "2026-01-01T00:00:01.000Z" },
            ],
          },
        });
      }
      return jsonResponse({ ok: true, data: { cursor: 7, events: [] } });
    });
    const invalidateTags = vi.fn();
    const invalidateByPrefix = vi.fn();
    const invalidateAll = vi.fn();
    const onInboxChanged = vi.fn();

    const channel = track(
      createSyncChannel({
        fetchImpl,
        defaultWaitMs: 30,
        hiddenWaitMs: 60,
        pollGapMs: 1,
        pollGapThresholdMs: 100000,
        cacheBridge: { invalidateTags, invalidateByPrefix, invalidateAll },
        onInboxChanged,
        onLog: () => {},
      }),
    );

    const knowledgeEvents: SyncEvent[] = [];
    const allEvents: SyncEvent[] = [];
    channel.subscribe("knowledge.changed", (event) => knowledgeEvents.push(event));
    channel.subscribe("*", (event) => allEvents.push(event));

    channel.start();
    await waitUntil(() => knowledgeEvents.length > 0);
    channel.stop();

    expect(calls[0]).toContain("cursor=0&waitMs=0");
    expect(calls[1]).toContain("cursor=5&waitMs=30");
    expect(knowledgeEvents).toHaveLength(1);
    expect(knowledgeEvents[0]?.seq).toBe(6);
    expect(allEvents).toHaveLength(2);
    expect(channel.cursor).toBe(7);

    expect(invalidateTags).toHaveBeenCalledWith(expect.arrayContaining(["knowledge:vault", "knowledge:tree"]));
    expect(invalidateByPrefix).toHaveBeenCalledWith(expect.arrayContaining(["/knowledge"]));
    expect(onInboxChanged).toHaveBeenCalledTimes(1);
    expect(invalidateAll).not.toHaveBeenCalled();
  });

  it("reset:true 触发一次广域缓存失效（invalidateAll）", async () => {
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse({ ok: true, data: { cursor: 9, events: [] } });
      }
      if (calls === 2) {
        return jsonResponse({
          ok: true,
          data: { cursor: 9, events: [{ seq: 9, topic: "project.changed", at: "x" }], reset: true },
        });
      }
      return jsonResponse({ ok: true, data: { cursor: 9, events: [] } });
    });
    const invalidateAll = vi.fn();
    const invalidateTags = vi.fn();
    const invalidateByPrefix = vi.fn();
    const channel = track(
      createSyncChannel({
        fetchImpl,
        defaultWaitMs: 30,
        pollGapMs: 1,
        pollGapThresholdMs: 100000,
        cacheBridge: { invalidateAll, invalidateTags, invalidateByPrefix },
        onLog: () => {},
      }),
    );
    channel.start();
    await waitUntil(() => invalidateAll.mock.calls.length > 0);
    channel.stop();
    expect(invalidateAll).toHaveBeenCalledTimes(1);
    expect(channel.cursor).toBe(9);
  });

  it("订阅退订生效；单个 listener 抛错不影响其他 listener", async () => {
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return jsonResponse({ ok: true, data: { cursor: 1, events: [] } });
      if (calls === 2) return jsonResponse({ ok: true, data: { cursor: 2, events: [{ seq: 2, topic: "ticket.changed", at: "x" }] } });
      return jsonResponse({ ok: true, data: { cursor: 2, events: [] } });
    });
    const channel = track(
      createSyncChannel({
        fetchImpl,
        defaultWaitMs: 30,
        pollGapMs: 1,
        pollGapThresholdMs: 100000,
        cacheBridge: { invalidateTags: vi.fn(), invalidateByPrefix: vi.fn(), invalidateAll: vi.fn() },
        onLog: () => {},
      }),
    );
    const seen: number[] = [];
    channel.subscribe("ticket.changed", () => {
      throw new Error("bad listener");
    });
    const unsubscribe = channel.subscribe("ticket.changed", (event) => seen.push(event.seq));
    channel.start();
    await waitUntil(() => seen.length > 0);
    unsubscribe();
    channel.stop();
    expect(seen).toEqual([2]);
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  it("normalizeSyncEventsResponse 兼容 ApiEnvelope {ok,data} 与裸响应，过滤非静态事件", () => {
    expect(normalizeSyncEventsResponse({ ok: true, data: { cursor: 3, events: [{ seq: 1, topic: "x", at: "t" }] } })).toEqual({
      cursor: 3,
      events: [{ seq: 1, topic: "x", at: "t" }],
    });
    expect(normalizeSyncEventsResponse({ cursor: 2, events: "bad" })).toEqual({ cursor: 2, events: [] });
    expect(normalizeSyncEventsResponse(null)).toEqual({ cursor: 0, events: [] });
  });
});

describe("SyncChannel · 可见性与 waitMs", () => {
  it("隐藏时下一轮 waitMs=30000，重新可见立即唤醒并恢复 15000", async () => {
    const listeners = new Set<() => void>();
    let state: "visible" | "hidden" = "visible";
    const doc = {
      get visibilityState() {
        return state;
      },
      get hidden() {
        return state === "hidden";
      },
      addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
    };
    const calls: Array<{ waitMs: number; aborted: boolean }> = [];
    const fetchImpl = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      const waitMs = Number(url.searchParams.get("waitMs"));
      const record = { waitMs, aborted: false };
      calls.push(record);
      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => resolve(jsonResponse({ ok: true, data: { cursor: 0, events: [] } })), Math.max(waitMs, 0) + 1);
        init?.signal?.addEventListener("abort", () => {
          record.aborted = true;
          clearTimeout(timer);
          reject(new Error("aborted"));
        });
      });
    };
    const channel = track(
      createSyncChannel({
        fetchImpl,
        document: doc,
        defaultWaitMs: 30,
        hiddenWaitMs: 60,
        pollGapThresholdMs: 0,
        pollGapMs: 0,
        onLog: () => {},
      }),
    );

    channel.start();
    await waitUntil(() => calls.length >= 2);
    expect(calls[0]?.waitMs).toBe(0); // baseline
    expect(calls[1]?.waitMs).toBe(30);

    state = "hidden";
    for (const listener of [...listeners]) listener();
    await waitUntil(() => calls.length >= 3);
    expect(calls[2]?.waitMs).toBe(60);

    state = "visible";
    for (const listener of [...listeners]) listener();
    await waitUntil(() => calls.length >= 4);
    expect(calls[3]?.waitMs).toBe(30);
    expect(calls[2]?.aborted).toBe(true);
    channel.stop();
    expect(listeners.size).toBe(0);
  });
});

describe("SyncChannel · 断线退避与 stop 清理", () => {
  it("连续失败走 1s→2s→5s→15s 退避（可注入短档位验证），日志不打印 URL", async () => {
    let attempts = 0;
    const fetchImpl = vi.fn(async () => {
      attempts += 1;
      throw new Error("network down https://secret.example/x?token=abc");
    });
    const delays: number[] = [];
    const logs: string[] = [];
    const setTimeoutFn = (callback: () => void, delayMs: number) => {
      delays.push(delayMs);
      return setTimeout(callback, delayMs);
    };
    const channel = track(
      createSyncChannel({
        fetchImpl,
        setTimeoutFn,
        clearTimeoutFn: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
        defaultWaitMs: 10,
        hiddenWaitMs: 20,
        requestTimeoutExtraMs: 100,
        backoffMs: [10, 20, 40, 80],
        pollGapMs: 1,
        onLog: (message) => logs.push(message),
      }),
    );
    channel.start();
    await waitUntil(() => attempts >= 3);
    channel.stop();
    const backoffApplied = delays.filter((value) => [10, 20, 40, 80].includes(value));
    expect(backoffApplied.slice(0, 2)).toEqual([10, 20]);
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.every((line) => !line.includes("http") && !line.includes("token"))).toBe(true);
  });

  it("start 幂等：二次 start 不会起第二条循环", async () => {
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return jsonResponse({ ok: true, data: { cursor: 0, events: [] } });
    });
    const channel = track(
      createSyncChannel({
        fetchImpl,
        defaultWaitMs: 20,
        pollGapMs: 1,
        pollGapThresholdMs: 100000,
        cacheBridge: { invalidateTags: vi.fn(), invalidateByPrefix: vi.fn(), invalidateAll: vi.fn() },
        onLog: () => {},
      }),
    );
    channel.start();
    channel.start();
    expect(calls).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(calls).toBeGreaterThanOrEqual(1);
    channel.stop();
  });

  it("stop 幂等：abort 在途 fetch、清理定时器与会话，不再发起新请求", async () => {
    let calls = 0;
    let aborted = false;
    const fetchImpl = (_input: RequestInfo | URL, init?: RequestInit) => {
      calls += 1;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        });
      });
    };
    const channel = track(
      createSyncChannel({
        fetchImpl,
        defaultWaitMs: 15000,
        onLog: () => {},
      }),
    );
    channel.start();
    await waitUntil(() => calls === 1);
    expect(channel.isRunning()).toBe(true);
    channel.stop();
    channel.stop();
    expect(aborted).toBe(true);
    expect(channel.isRunning()).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toBe(1);
  });
});

describe("SyncChannel · registerSyncChannel 宿主挂载入口", () => {
  it("ctx.effect 注册生命周期：回调内 start，dispose 后 stop；单例被复用", async () => {
    const effects: Array<() => unknown> = [];
    const ctx = { effect: (callback: () => unknown) => { effects.push(callback); return () => {}; } };
    const fetchImpl = vi.fn(async () => jsonResponse({ ok: true, data: { cursor: 0, events: [] } }));
    const dispose = registerSyncChannel(ctx, {
      fetchImpl,
      defaultWaitMs: 20,
      pollGapMs: 1,
      pollGapThresholdMs: 100000,
      onLog: () => {},
    });
    expect(effects).toHaveLength(1);
    expect(getSyncChannel().isRunning()).toBe(false);
    const returned = effects[0]?.();
    expect(typeof returned).toBe("function");
    expect(getSyncChannel().isRunning()).toBe(true);
    dispose();
    expect(getSyncChannel().isRunning()).toBe(false);
  });

  it("无 ctx.effect 时直接 start 并返回可重复调用的 disposer", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ ok: true, data: { cursor: 0, events: [] } }));
    const dispose = registerSyncChannel(null, {
      fetchImpl,
      defaultWaitMs: 20,
      pollGapMs: 1,
      pollGapThresholdMs: 100000,
      onLog: () => {},
    });
    expect(getSyncChannel().isRunning()).toBe(true);
    dispose();
    dispose();
    expect(getSyncChannel().isRunning()).toBe(false);
  });
});
