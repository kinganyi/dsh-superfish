import { describe, expect, it } from "vitest";
import {
  W24SyncHub,
  createW24SyncHub,
  getW24SyncHub,
  resetW24SyncHubForTests,
  topicForWritePath,
} from "../src/app/sync/w24-sync-hub.ts";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("W24 SyncHub · ring + cursor", () => {
  it("publish 返回递增 seq 的 SyncEvent，并重置 lastSeq", () => {
    const hub = createW24SyncHub({ now: () => Date.parse("2026-01-01T00:00:00.000Z") });
    const first = hub.publish("project.changed", "p1");
    const second = hub.publish("delivery.changed");
    expect(first).toEqual({
      seq: 1,
      topic: "project.changed",
      resourceKey: "p1",
      at: "2026-01-01T00:00:00.000Z",
    });
    expect(second.seq).toBe(2);
    expect(second.resourceKey).toBeUndefined();
    expect(hub.lastSeq).toBe(2);
    expect(hub.size).toBe(2);
    expect(hub.capacity).toBe(2000);
  });

  it("publish 校验 topic：空串 / 超 80 字符拒绝，80 字符合法", () => {
    const hub = createW24SyncHub();
    expect(() => hub.publish("")).toThrow();
    expect(() => hub.publish("   ")).toThrow();
    expect(() => hub.publish("x".repeat(81))).toThrow();
    expect(hub.publish("x".repeat(80)).seq).toBe(1);
  });

  it("readSince 只返回 seq > cursor 的事件并按 limit 截断", () => {
    const hub = createW24SyncHub();
    for (let i = 0; i < 5; i += 1) hub.publish("project.changed");
    expect(hub.readSince(0).events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(hub.readSince(0).cursor).toBe(5);
    expect(hub.readSince(2).events.map((e) => e.seq)).toEqual([3, 4, 5]);
    expect(hub.readSince(5)).toEqual({ cursor: 5, events: [] });
    expect(hub.readSince(999).events).toEqual([]);

    const page = hub.readSince(0, 2);
    expect(page.events.map((e) => e.seq)).toEqual([1, 2]);
    expect(page.cursor).toBe(2);
    expect(hub.readSince(page.cursor, 2).events.map((e) => e.seq)).toEqual([3, 4]);
  });

  it("环形覆盖：容量 3 发布 5 条后 cursor 过旧返回 reset:true 与新窗口，不悄悄丢事件", () => {
    const hub = createW24SyncHub({ capacity: 3 });
    for (let i = 0; i < 5; i += 1) hub.publish("project.changed");
    expect(hub.size).toBe(3);
    const stale = hub.readSince(0);
    expect(stale.reset).toBe(true);
    expect(stale.events.map((e) => e.seq)).toEqual([3, 4, 5]);
    expect(stale.cursor).toBe(5);

    expect(hub.readSince(1).reset).toBe(true);
    expect(hub.readSince(2).reset).toBeUndefined();
    expect(hub.readSince(2).events.map((e) => e.seq)).toEqual([3, 4, 5]);
    expect(hub.readSince(5).events).toEqual([]);

    // seq 单调不复用：溢出后继续从 6 开始
    expect(hub.publish("project.changed").seq).toBe(6);
  });

  it("容量默认 2000（可配置）", () => {
    expect(createW24SyncHub().capacity).toBe(2000);
    expect(createW24SyncHub({ capacity: 7 }).capacity).toBe(7);
    expect(new W24SyncHub({ capacity: 0 }).capacity).toBe(2000);
  });
});

describe("W24 SyncHub · waitForEvents 长轮询", () => {
  it("已有 seq > cursor 的事件时立即返回", async () => {
    const hub = createW24SyncHub();
    hub.publish("inbox.changed", "i1");
    const start = Date.now();
    const result = await hub.waitForEvents(0, 5000);
    expect(Date.now() - start).toBeLessThan(200);
    expect(result.events).toHaveLength(1);
    expect(result.events[0].topic).toBe("inbox.changed");
    expect(result.cursor).toBe(1);
  });

  it("挂起时一次 publish 唤醒全部并发等待者", async () => {
    const hub = createW24SyncHub();
    const p1 = hub.waitForEvents(0, 5000);
    const p2 = hub.waitForEvents(0, 5000);
    const p3 = hub.waitForEvents(0, 5000);
    expect(hub.waiterCount).toBe(3);

    hub.publish("delivery.changed", "d1");
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    for (const result of [r1, r2, r3]) {
      expect(result.events).toHaveLength(1);
      expect(result.events[0].topic).toBe("delivery.changed");
    }
    expect(hub.waiterCount).toBe(0);
  });

  it("超时返回空 events 与当前 cursor", async () => {
    const hub = createW24SyncHub();
    hub.publish("project.changed");
    const start = Date.now();
    const result = await hub.waitForEvents(1, 30);
    expect(Date.now() - start).toBeGreaterThanOrEqual(20);
    expect(result.events).toEqual([]);
    expect(result.cursor).toBe(1);
    expect(hub.waiterCount).toBe(0);
  });

  it("waitMs=0 立即返回；AbortSignal 立即清理等待集合与定时器", async () => {
    const hub = createW24SyncHub();
    const immediate = await hub.waitForEvents(0, 0);
    expect(immediate.events).toEqual([]);

    const controller = new AbortController();
    const pending = hub.waitForEvents(0, 10000, controller.signal);
    expect(hub.waiterCount).toBe(1);
    controller.abort();
    const aborted = await pending;
    expect(aborted.events).toEqual([]);
    expect(hub.waiterCount).toBe(0);
    // 已 abort 的 signal 下次直接返回
    const after = await hub.waitForEvents(0, 10000, controller.signal);
    expect(after.events).toEqual([]);

    await sleep(5);
    expect(hub.waiterCount).toBe(0);
  });

  it("等待者一旦被 publish 唤醒就不会被超时定时器重复 resolve", async () => {
    const hub = createW24SyncHub();
    const pending = hub.waitForEvents(0, 30);
    hub.publish("ticket.changed");
    const result = await pending;
    expect(result.events).toHaveLength(1);
    await sleep(40);
    expect(hub.waiterCount).toBe(0);
  });
});

describe("W24 SyncHub · topicForWritePath 写路径映射", () => {
  it("非写请求一律 null", () => {
    expect(topicForWritePath("GET", "/projects/p1")).toBeNull();
    expect(topicForWritePath("HEAD", "/inbox")).toBeNull();
    expect(topicForWritePath("OPTIONS", "/vault/docs")).toBeNull();
  });

  it("写请求按域映射到权威 topic", () => {
    expect(topicForWritePath("POST", "/projects/p1/goal")).toBe("project.changed");
    expect(topicForWritePath("PATCH", "/projects/p1/key-results/kr1")).toBe("delivery.changed");
    expect(topicForWritePath("POST", "/projects/p1/deliveries/d1/accept")).toBe("delivery.changed");
    expect(topicForWritePath("POST", "/artifacts/a1")).toBe("delivery.changed");
    expect(topicForWritePath("POST", "/library/items/i1/accept")).toBe("library.changed");
    expect(topicForWritePath("POST", "/inbox/questions/q1/answer")).toBe("inbox.changed");
    expect(topicForWritePath("POST", "/policies/p1/revoke")).toBe("policy.changed");
    expect(topicForWritePath("POST", "/steering/rooms/r1/messages")).toBe("steering.changed");
    expect(topicForWritePath("POST", "/vault/docs")).toBe("knowledge.changed");
    expect(topicForWritePath("POST", "/onboarding/commit")).toBe("onboarding.changed");
    expect(topicForWritePath("POST", "/sessions/s1/claim")).toBe("session.changed");
    expect(topicForWritePath("POST", "/bots/b1/version")).toBe("bot.changed");
    expect(topicForWritePath("POST", "/settings/general")).toBe("settings.changed");
    expect(topicForWritePath("POST", "/evolution/adopt")).toBe("evolution.changed");
    expect(topicForWritePath("POST", "/truth/mark-forgotten")).toBe("truth.changed");
    expect(topicForWritePath("POST", "/tickets/t1/answer")).toBe("ticket.changed");
  });

  it("兼容 /superfish/api 前缀、/v3 与 /n1 子路径及 query", () => {
    expect(topicForWritePath("post", "/superfish/api/v3/projects/p1/goal?x=1")).toBe("project.changed");
    expect(topicForWritePath("POST", "/superfish/api/n1/projects/p1/outcomes")).toBe("delivery.changed");
    expect(topicForWritePath("PUT", "/superfish/api/v3/knowledge/docs/d1")).toBe("knowledge.changed");
    expect(topicForWritePath("DELETE", "/superfish/api/artifacts/a1?force=1")).toBe("delivery.changed");
  });

  it("未知写路径返回 null（不瞎发通知）", () => {
    expect(topicForWritePath("POST", "/totally-unknown/path")).toBeNull();
    expect(topicForWritePath("POST", "")).toBeNull();
  });
});

describe("W24 SyncHub · 进程单例", () => {
  it("getW24SyncHub 返回同一实例；reset 后可换新", () => {
    resetW24SyncHubForTests();
    const a = getW24SyncHub();
    expect(a).toBe(getW24SyncHub());
    resetW24SyncHubForTests();
    expect(getW24SyncHub()).not.toBe(a);
    resetW24SyncHubForTests();
  });
});
