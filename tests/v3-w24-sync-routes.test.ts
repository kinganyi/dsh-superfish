import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { RouteContext } from "../src/host/route-helpers.ts";
import { createW24SyncHub, type W24SyncHub } from "../src/app/sync/w24-sync-hub.ts";
import {
  createW24SyncRouteHandler,
  isW24SyncEventsRequest,
  tryHandleW24SyncRoutes,
} from "../src/host/routes/w24-sync-routes.ts";

interface CapturedReply {
  readonly statusCode: number;
  readonly ok: boolean;
  readonly data: unknown;
  readonly error: unknown;
}

interface CtxOptions {
  readonly subpath?: string;
  readonly method?: string;
  readonly query?: string;
  readonly isOwner?: boolean;
  readonly destroyed?: boolean;
  readonly url?: string;
}

function makeCtx(options: CtxOptions = {}) {
  const replies: CapturedReply[] = [];
  let denied = 0;
  const req = new EventEmitter() as EventEmitter & { url?: string };
  req.url = options.url ?? "/superfish/api/sync/events";
  const sp = new URLSearchParams(options.query ?? "");
  const isOwner = options.isOwner ?? true;
  const ctx = {
    req,
    res: { destroyed: options.destroyed ?? false },
    peer: undefined,
    method: options.method ?? "GET",
    subpath: options.subpath ?? "/sync/events",
    seg: [],
    sp,
    isOwner,
    sendJson: (statusCode: number, ok: boolean, data: unknown, error: unknown) => {
      replies.push({ statusCode, ok, data, error });
    },
    denyOwnerRequired: () => {
      denied += 1;
    },
    requireOwner: () => {
      if (!isOwner) {
        denied += 1;
        return false;
      }
      return true;
    },
  } as unknown as RouteContext;
  return { ctx, replies, req, denied: () => denied };
}

describe("W24 sync route · 匹配与门禁", () => {
  it("非本路由返回 false 且不响应", async () => {
    const hub = createW24SyncHub();
    const handler = createW24SyncRouteHandler({ hub });
    const { ctx, replies } = makeCtx({ subpath: "/projects" });
    expect(await handler(ctx)).toBe(false);
    expect(replies).toHaveLength(0);
  });

  it("isW24SyncEventsRequest 精确匹配 /sync/events 与 /v3/sync/events，不误配前缀近似", () => {
    expect(isW24SyncEventsRequest({ subpath: "/sync/events", req: { url: "/superfish/api/sync/events" } } as never)).toBe(true);
    expect(isW24SyncEventsRequest({ subpath: "/v3/sync/events", req: { url: "/superfish/api/v3/sync/events" } } as never)).toBe(true);
    expect(isW24SyncEventsRequest({ subpath: "/sync/eventsX", req: { url: "/superfish/api/sync/eventsX" } } as never)).toBe(false);
    expect(isW24SyncEventsRequest({ subpath: "/projects", req: { url: "/superfish/api/projects" } } as never)).toBe(false);
  });

  it("非 owner 走 requireOwner 门禁：拒绝、不调用 hub、不再响应", async () => {
    const waitForEvents = vi.fn();
    const hub = { waitForEvents } as unknown as W24SyncHub;
    const handler = createW24SyncRouteHandler({ hub });
    const { ctx, replies, denied } = makeCtx({ isOwner: false });
    expect(await handler(ctx)).toBe(true);
    expect(denied()).toBe(1);
    expect(waitForEvents).not.toHaveBeenCalled();
    expect(replies).toHaveLength(0);
  });

  it("同路径非 GET 返回 405（owner 已通过）", async () => {
    const hub = createW24SyncHub();
    const handler = createW24SyncRouteHandler({ hub });
    const { ctx, replies } = makeCtx({ method: "POST" });
    expect(await handler(ctx)).toBe(true);
    expect(replies).toHaveLength(1);
    expect(replies[0]?.statusCode).toBe(405);
    expect((replies[0]?.error as { code: string }).code).toBe("W24_SYNC_METHOD_NOT_ALLOWED");
  });
});

describe("W24 sync route · query 解析", () => {
  function collector() {
    const calls: Array<{ cursor: number; waitMs: number }> = [];
    const hub = {
      waitForEvents: async (cursor: number, waitMs: number) => {
        calls.push({ cursor, waitMs });
        return { cursor, events: [] };
      },
    } as unknown as W24SyncHub;
    return { calls, handler: createW24SyncRouteHandler({ hub }) };
  }

  it("cursor 默认 0；非有限数按 0；waitMs 默认 15000", async () => {
    const { calls, handler } = collector();
    await handler(makeCtx({ query: "" }).ctx);
    expect(calls.at(-1)).toEqual({ cursor: 0, waitMs: 15000 });
    await handler(makeCtx({ query: "cursor=abc&waitMs=not-a-number" }).ctx);
    expect(calls.at(-1)).toEqual({ cursor: 0, waitMs: 15000 });
    await handler(makeCtx({ query: "cursor=42" }).ctx);
    expect(calls.at(-1)).toEqual({ cursor: 42, waitMs: 15000 });
  });

  it("waitMs 夹在 0..30000，负数按 0", async () => {
    const { calls, handler } = collector();
    await handler(makeCtx({ query: "waitMs=999999" }).ctx);
    expect(calls.at(-1)?.waitMs).toBe(30000);
    await handler(makeCtx({ query: "waitMs=-5" }).ctx);
    expect(calls.at(-1)?.waitMs).toBe(0);
    await handler(makeCtx({ query: "waitMs=2000" }).ctx);
    expect(calls.at(-1)?.waitMs).toBe(2000);
  });

  it("maxWaitMs 依赖上限生效", async () => {
    const calls: number[] = [];
    const hub = {
      waitForEvents: async (_cursor: number, waitMs: number) => {
        calls.push(waitMs);
        return { cursor: 0, events: [] };
      },
    } as unknown as W24SyncHub;
    const handler = createW24SyncRouteHandler({ hub, maxWaitMs: 4000 });
    await handler(makeCtx({ query: "waitMs=99999" }).ctx);
    expect(calls.at(-1)).toBe(4000);
    await handler(makeCtx({ query: "" }).ctx);
    expect(calls.at(-1)).toBe(4000);
  });
});

describe("W24 sync route · 长轮询与断开", () => {
  it("已有事件时立即 200 返回信封数据", async () => {
    const hub = createW24SyncHub();
    hub.publish("inbox.changed", "i1");
    const handler = createW24SyncRouteHandler({ hub });
    const { ctx, replies } = makeCtx({ query: "cursor=0&waitMs=1000" });
    expect(await handler(ctx)).toBe(true);
    expect(replies).toHaveLength(1);
    expect(replies[0]?.statusCode).toBe(200);
    expect(replies[0]?.ok).toBe(true);
    const data = replies[0]?.data as { cursor: number; events: Array<{ topic: string }> };
    expect(data.cursor).toBe(1);
    expect(data.events[0]?.topic).toBe("inbox.changed");
  });

  it("无事件挂起后被 publish 唤醒并返回新事件", async () => {
    const hub = createW24SyncHub();
    const handler = createW24SyncRouteHandler({ hub });
    const { ctx, replies } = makeCtx({ query: "cursor=0&waitMs=5000" });
    const pending = handler(ctx);
    await new Promise((resolve) => setTimeout(resolve, 10));
    hub.publish("delivery.changed", "d1");
    expect(await pending).toBe(true);
    expect(replies).toHaveLength(1);
    const data = replies[0]?.data as { cursor: number; events: Array<{ topic: string; resourceKey?: string }> };
    expect(data.events[0]?.topic).toBe("delivery.changed");
    expect(data.events[0]?.resourceKey).toBe("d1");
    expect(data.cursor).toBe(1);
  });

  it("req close 时 abort 挂起并立即返回（不泄漏等待者）", async () => {
    const hub = createW24SyncHub();
    const handler = createW24SyncRouteHandler({ hub });
    const { ctx, replies } = makeCtx({ query: "cursor=0&waitMs=30000" });
    const pending = handler(ctx);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(hub.waiterCount).toBe(1);
    ctx.req.emit("close");
    const raced = await Promise.race([
      pending.then(() => "done"),
      new Promise((resolve) => setTimeout(() => resolve("timeout"), 1000)),
    ]);
    expect(raced).toBe("done");
    expect(replies).toHaveLength(1);
    expect(replies[0]?.statusCode).toBe(200);
    expect(hub.waiterCount).toBe(0);
  });

  it("res.destroyed 时不写响应但仍返回 true", async () => {
    const hub = createW24SyncHub();
    hub.publish("x.changed");
    const handler = createW24SyncRouteHandler({ hub });
    const { ctx, replies } = makeCtx({ query: "cursor=0&waitMs=0", destroyed: true });
    expect(await handler(ctx)).toBe(true);
    expect(replies).toHaveLength(0);
  });

  it("tryHandleW24SyncRoutes 便捷入口可被调用（默认单例 hub）", async () => {
    const { ctx, replies } = makeCtx({ query: "cursor=0&waitMs=0" });
    expect(await tryHandleW24SyncRoutes(ctx)).toBe(true);
    expect(replies[0]?.statusCode).toBe(200);
  });
});
