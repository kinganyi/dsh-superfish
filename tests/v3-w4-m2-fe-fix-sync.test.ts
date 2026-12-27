import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createSyncChannel,
  type SyncChannel,
  type SyncChannelDeps,
  type SyncEvent,
} from "../src/client/sync/SyncChannel.ts";
import { getSyncChannel, registerSyncChannel, resetSyncChannelForTests } from "../src/client/sync/index.ts";
import {
  clearSuperfishCache,
  isSuperfishTaggedCacheFresh,
  peekSuperfishCache,
  superfishCacheKeys,
  superfishTagVersion,
  writeSuperfishCache,
  writeSuperfishTaggedCache,
} from "../src/client/cache.ts";
import { stageN1ReadTags } from "../src/client/cache-tags.ts";

const channels: SyncChannel[] = [];
afterEach(() => {
  for (const channel of channels.splice(0)) channel.stop();
  resetSyncChannelForTests();
  clearSuperfishCache();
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

describe("W4 M2 FE 修复 · O6 baseline 游标对齐（首屏不回放历史）", () => {
  it("首屏 cursor=0 返回 2000 条历史事件：0 次缓存失效、0 条 listener；后续长轮询只对增量精准失效一次", async () => {
    const history: SyncEvent[] = Array.from({ length: 2000 }, (_, index) => ({
      seq: index + 1,
      topic: "delivery.changed",
      resourceKey: `/v3/projects/p1/outcomes/o${index}`,
      at: "2026-12-27T00:00:00.000Z",
    }));
    let resolveSecond: ((value: Response) => void) | null = null;
    const urls: string[] = [];
    const fetchImpl = vi.fn((input: RequestInfo | URL) => {
      urls.push(String(input));
      if (urls.length === 1) return Promise.resolve(jsonResponse({ ok: true, data: { cursor: 2000, events: history } }));
      if (urls.length === 2) return new Promise<Response>((resolve) => { resolveSecond = resolve; });
      return Promise.resolve(jsonResponse({ ok: true, data: { cursor: 2001, events: [] } }));
    });
    const invalidateTags = vi.fn();
    const invalidateByPrefix = vi.fn();
    const invalidateAll = vi.fn();
    const seen: SyncEvent[] = [];
    const channel = createSyncChannel({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      defaultWaitMs: 30,
      pollGapMs: 1,
      pollGapThresholdMs: 100000,
      cacheBridge: { invalidateTags, invalidateByPrefix, invalidateAll },
      onLog: () => {},
    });
    channels.push(channel);
    channel.subscribe("*", (event) => seen.push(event));
    channel.start();
    await waitUntil(() => urls.length >= 2);

    // baseline consumed: cursor is now 2000, no cache callback and no listener has fired.
    expect(channel.cursor).toBe(2000);
    expect(urls[0]).toContain("cursor=0&waitMs=0");
    expect(urls[1]).toContain("cursor=2000&waitMs=30");
    expect(invalidateTags).not.toHaveBeenCalled();
    expect(invalidateByPrefix).not.toHaveBeenCalled();
    expect(invalidateAll).not.toHaveBeenCalled();
    expect(seen).toHaveLength(0);

    resolveSecond!(jsonResponse({
      ok: true,
      data: { cursor: 2001, events: [{ seq: 2001, topic: "delivery.changed", resourceKey: "p1", at: "t" }] },
    }));
    await waitUntil(() => seen.length >= 1);
    channel.stop();
    expect(seen).toHaveLength(1);
    expect(seen[0]?.seq).toBe(2001);
    expect(invalidateTags).toHaveBeenCalledTimes(1);
    expect(invalidateByPrefix).toHaveBeenCalledTimes(1);
  });

  it("断线重连从已保存游标续传：重连 URL 的 cursor 是最新游标，不再回 0 重放", async () => {
    const urls: string[] = [];
    let n = 0;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      urls.push(String(input));
      n += 1;
      if (n === 1) return jsonResponse({ ok: true, data: { cursor: 1500, events: [] } });
      if (n === 2) return jsonResponse({ ok: true, data: { cursor: 1501, events: [{ seq: 1501, topic: "project.changed", at: "t" }] } });
      if (n === 3) throw new Error("network down");
      return jsonResponse({ ok: true, data: { cursor: 1501, events: [] } });
    });
    const channel = createSyncChannel({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      defaultWaitMs: 30,
      pollGapMs: 1,
      pollGapThresholdMs: 100000,
      backoffMs: [1],
      cacheBridge: { invalidateTags: vi.fn(), invalidateByPrefix: vi.fn(), invalidateAll: vi.fn() },
      onLog: () => {},
    });
    channels.push(channel);
    channel.start();
    await waitUntil(() => urls.length >= 4);
    channel.stop();
    expect(urls[0]).toContain("cursor=0&waitMs=0");
    expect(urls[1]).toContain("cursor=1500");
    expect(urls[2]).toContain("cursor=1501");
    expect(urls[3]).toContain("cursor=1501");
    expect(urls[3]).not.toContain("cursor=0");
  });
});

describe("W4 M2 FE 修复 · O7 topic→真实缓存失效对齐", () => {
  it("project.changed + resourceKey 项目路径：对应 project:{id} 的会话与详情缓存失效，其它项目不受影响", async () => {
    clearSuperfishCache();
    const p1Sessions = stageN1ReadTags("listProjectSessions", { projectId: "p1" });
    const p1Detail = stageN1ReadTags("getProject", { projectId: "p1" });
    const p2Sessions = stageN1ReadTags("listProjectSessions", { projectId: "p2" });
    writeSuperfishTaggedCache("n1:1:/superfish/api/n1/projects/p1/sessions", { items: [] }, p1Sessions, 60_000);
    writeSuperfishTaggedCache("n1:1:/superfish/api/n1/projects/p1", { id: "p1" }, p1Detail, 60_000);
    writeSuperfishTaggedCache("n1:1:/superfish/api/n1/projects/p2/sessions", { items: [] }, p2Sessions, 60_000);
    expect(isSuperfishTaggedCacheFresh("n1:1:/superfish/api/n1/projects/p1/sessions")).toBe(true);

    let step = 0;
    const fetchImpl = vi.fn(async () => {
      step += 1;
      if (step === 1) return jsonResponse({ ok: true, data: { cursor: 1, events: [] } });
      if (step === 2) {
        return jsonResponse({
          ok: true,
          data: { cursor: 2, events: [{ seq: 2, topic: "project.changed", resourceKey: "/v3/projects/p1/sessions", at: "t" }] },
        });
      }
      return jsonResponse({ ok: true, data: { cursor: 2, events: [] } });
    });
    const channel = createSyncChannel({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      defaultWaitMs: 30,
      pollGapMs: 1,
      pollGapThresholdMs: 100000,
      onLog: () => {},
    });
    channels.push(channel);
    channel.start();
    await waitUntil(() => !isSuperfishTaggedCacheFresh("n1:1:/superfish/api/n1/projects/p1/sessions"));
    channel.stop();
    expect(isSuperfishTaggedCacheFresh("n1:1:/superfish/api/n1/projects/p1/sessions")).toBe(false);
    expect(isSuperfishTaggedCacheFresh("n1:1:/superfish/api/n1/projects/p1")).toBe(false);
    expect(isSuperfishTaggedCacheFresh("n1:1:/superfish/api/n1/projects/p2/sessions")).toBe(true);
  });

  it("delivery.changed 让 /deliveries 与 /outcomes 的普通前缀缓存失效（不再用单数 /delivery）", async () => {
    clearSuperfishCache();
    writeSuperfishCache("/deliveries?projectId=p1", { data: 1, ts: 0, fetchedAt: Date.now(), durationMs: 1 });
    writeSuperfishCache("/outcomes?projectId=p1", { data: 1, ts: 0, fetchedAt: Date.now(), durationMs: 1 });
    writeSuperfishCache("/unrelated-keep", { data: 1, ts: 0, fetchedAt: Date.now(), durationMs: 1 });
    let step = 0;
    const fetchImpl = vi.fn(async () => {
      step += 1;
      if (step === 1) return jsonResponse({ ok: true, data: { cursor: 1, events: [] } });
      if (step === 2) return jsonResponse({ ok: true, data: { cursor: 2, events: [{ seq: 2, topic: "delivery.changed", at: "t" }] } });
      return jsonResponse({ ok: true, data: { cursor: 2, events: [] } });
    });
    const channel = createSyncChannel({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      defaultWaitMs: 30,
      pollGapMs: 1,
      pollGapThresholdMs: 100000,
      onLog: () => {},
    });
    channels.push(channel);
    channel.start();
    await waitUntil(() => !superfishCacheKeys().includes("/deliveries?projectId=p1"));
    channel.stop();
    expect(superfishCacheKeys()).not.toContain("/outcomes?projectId=p1");
    expect(superfishCacheKeys()).toContain("/unrelated-keep");
  });

  it("O5 前端侧：收到 rail 相关 topic 时失效 /rail 与便签/侧栏域前缀", () => {
    const bridge = { invalidateTags: vi.fn(), invalidateByPrefix: vi.fn(), invalidateAll: vi.fn() };
    let step = 0;
    const fetchImpl = vi.fn(async () => {
      step += 1;
      if (step === 1) return jsonResponse({ ok: true, data: { cursor: 1, events: [] } });
      if (step === 2) return jsonResponse({ ok: true, data: { cursor: 2, events: [{ seq: 2, topic: "rail.changed", at: "t" }] } });
      return jsonResponse({ ok: true, data: { cursor: 2, events: [] } });
    });
    const live = createSyncChannel({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      defaultWaitMs: 20,
      pollGapMs: 1,
      pollGapThresholdMs: 100000,
      cacheBridge: bridge,
      onLog: () => {},
    });
    channels.push(live);
    live.start();
    return waitUntil(() => bridge.invalidateByPrefix.mock.calls.length > 0).then(() => {
      live.stop();
      const prefixes = bridge.invalidateByPrefix.mock.calls.flatMap((c) => c[0] as string[]);
      expect(prefixes).toContain("/rail");
      expect(prefixes).toContain("/notes");
      expect(bridge.invalidateTags.mock.calls.flatMap((c) => c[0] as string[])).toContain("rail");
    });
  });
});

describe("W4 M2 FE 修复 · Y2 registerSyncChannel 引用计数", () => {
  it("两次注册后调第一个 disposer 循环仍在跑，第二个才停", () => {
    resetSyncChannelForTests();
    const deps: SyncChannelDeps = {
      fetchImpl: (async () => jsonResponse({ ok: true, data: { cursor: 0, events: [] } })) as unknown as typeof fetch,
      defaultWaitMs: 100000,
      onLog: () => {},
    };
    const d1 = registerSyncChannel(null, deps);
    const d2 = registerSyncChannel(null, deps);
    expect(getSyncChannel().isRunning()).toBe(true);
    d1();
    expect(getSyncChannel().isRunning()).toBe(true);
    d1();
    expect(getSyncChannel().isRunning()).toBe(true);
    d2();
    expect(getSyncChannel().isRunning()).toBe(false);
  });
});
