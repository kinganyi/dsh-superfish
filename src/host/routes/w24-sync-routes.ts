/**
 * W24 W2-A — `GET /superfish/api/sync/events` 单通道增量同步长轮询路由。
 *
 * 挂载方式（PM 在 `src/host/panel-routes.ts`，`/superfish/api` 前缀解析之后、默认 404 之前一行）：
 *   import { createW24SyncRouteHandler } from "./routes/w24-sync-routes.ts";
 *   const handleW24SyncRoute = createW24SyncRouteHandler();  // 模块顶层建一次，复用进程单例 hub
 *   ...
 *   if (await handleW24SyncRoute(rctx)) return;
 *
 * 写后 publish 建议接入点（panel-routes 每个写路由成功响应之后，同一进程内同步调用即可）：
 *   import { getW24SyncHub, topicForWritePath } from "../app/sync/w24-sync-hub.ts";
 *   const topic = topicForWritePath(method, parsed.subpath);
 *   if (topic) getW24SyncHub().publish(topic, resourceKey);
 *
 * 路由契约：GET /sync/events?cursor=<lastSeq>&waitMs=15000 →
 *   { cursor, events: [{ seq, topic, resourceKey?, at }], reset?: true }
 * 非 owner 走 ctx.requireOwner() 统一门禁（同 w24-truth-routes.ts 的写法）。
 */
import type { RouteContext } from "../route-helpers.ts";
import { W24_SYNC_MAX_WAIT_MS, getW24SyncHub, type W24SyncHub } from "../../app/sync/w24-sync-hub.ts";

export const W24_SYNC_ROUTE_SUBPATH = "/sync/events";

export interface W24SyncRouteDeps {
  /** Hub instance override for tests; defaults to the process-wide singleton. */
  readonly hub?: W24SyncHub;
  /** Max server-side wait; clamped to at most 30000 (default 30000). */
  readonly maxWaitMs?: number;
}

/** True for the main-panel `/sync/events` subpath and the `/v3/sync/events` compatible suffix. */
export function isW24SyncEventsRequest(rctx: Pick<RouteContext, "subpath" | "req">): boolean {
  const sub = String(rctx.subpath ?? "").trim();
  if (sub.length > 0) return sub === W24_SYNC_ROUTE_SUBPATH || sub === `/v3${W24_SYNC_ROUTE_SUBPATH}`;
  const raw = String(rctx.req?.url ?? "");
  const pathname = raw.split("?")[0] ?? "";
  return (
    pathname === `/superfish/api${W24_SYNC_ROUTE_SUBPATH}`
    || pathname === `/superfish/api/v3${W24_SYNC_ROUTE_SUBPATH}`
  );
}

function parseCursor(raw: string | null): number {
  if (raw === null || raw === "") return 0;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.trunc(value);
}

function parseWaitMs(raw: string | null, maxWaitMs: number): number {
  if (raw === null || raw === "") return Math.min(15000, maxWaitMs);
  const value = Number(raw);
  if (!Number.isFinite(value)) return Math.min(15000, maxWaitMs);
  return Math.min(Math.max(Math.trunc(value), 0), maxWaitMs);
}

/**
 * Build the route handler. The returned function returns false for unrelated paths so the
 * caller can continue dispatch; it returns true after it has handled a /sync/events request.
 */
export function createW24SyncRouteHandler(
  deps: W24SyncRouteDeps = {},
): (rctx: RouteContext) => Promise<boolean> {
  const hub = deps.hub ?? getW24SyncHub();
  const configured = Number.isFinite(Number(deps.maxWaitMs)) ? Math.trunc(Number(deps.maxWaitMs)) : W24_SYNC_MAX_WAIT_MS;
  const maxWaitMs = Math.max(0, Math.min(configured, W24_SYNC_MAX_WAIT_MS));

  return async function handleW24SyncRoute(rctx: RouteContext): Promise<boolean> {
    if (!isW24SyncEventsRequest(rctx)) return false;

    if (!rctx.requireOwner()) return true;

    if (rctx.method !== "GET") {
      rctx.sendJson(405, false, null, { code: "W24_SYNC_METHOD_NOT_ALLOWED", message: "仅支持 GET。" });
      return true;
    }
    // A request/response already closed before the long poll starts would register a waiter
    // nobody can wake (Node emits 'close' only once). Return at once instead of hanging.
    const reqState = rctx.req as unknown as { destroyed?: boolean; aborted?: boolean; readableEnded?: boolean };
    if (reqState.destroyed === true || reqState.aborted === true || reqState.readableEnded === true
      || rctx.res.destroyed === true || rctx.res.writableEnded === true) {
      return true;
    }

    const cursor = parseCursor(rctx.sp.get("cursor"));
    const waitMs = parseWaitMs(rctx.sp.get("waitMs"), maxWaitMs);

    const abort = new AbortController();
    const onClose = (): void => {
      try {
        abort.abort();
      } catch {
        // Abort is best-effort and must never throw into the request lifecycle.
      }
    };
    const req = rctx.req as unknown as {
      on?: (event: string, listener: () => void) => unknown;
      removeListener?: (event: string, listener: () => void) => unknown;
    };
    try {
      req.on?.("close", onClose);
    } catch {
      // A synthetic RequestContext may not have an EventEmitter; the wait still works.
    }

    try {
      const result = await hub.waitForEvents(cursor, waitMs, abort.signal);
      if (!rctx.res.writableEnded && !rctx.res.destroyed) rctx.sendJson(200, true, result, null);
      return true;
    } catch {
      if (!rctx.res.writableEnded && !rctx.res.destroyed) {
        rctx.sendJson(503, false, null, { code: "W24_SYNC_UNAVAILABLE", message: "同步通道暂不可用。" });
      }
      return true;
    } finally {
      try {
        req.removeListener?.("close", onClose);
      } catch {
        // Removing a listener is best-effort.
      }
    }
  };
}

/** One-call convenience wrapper (the handler closure is cheap; prefer createW24SyncRouteHandler once). */
export function tryHandleW24SyncRoutes(rctx: RouteContext, deps: W24SyncRouteDeps = {}): Promise<boolean> {
  return createW24SyncRouteHandler(deps)(rctx);
}
