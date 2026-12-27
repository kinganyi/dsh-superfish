/**
 * W2-B K7 — owner-only async forward delivery confirmation route.
 *
 * Mount (integration window; this worktree does not edit panel-routes.ts):
 *   append `createW24ForwardRouteHandler({ forwardService })` to panel-routes DOMAIN_ROUTES.
 *   Paths sit under `/w24-forward` (panel prefix → `/superfish/api/w24-forward/...`):
 *
 *   POST /w24-forward/deliver              body = ForwardRequestInput + requestId → ForwardReceipt
 *   GET  /w24-forward/receipts/:requestId  read the first receipt for a requestId (idempotent)
 *
 * Every path is behind `rctx.requireOwner()` FIRST. The receipt says only "已进入投递队列" /
 * "已交由宿主投递" — a delivery acceptance is not a read/acceptance by the other party.
 */
import type { RouteContext } from "../route-helpers.ts";
import type { ForwardService, ForwardReceipt } from "../../app/forward-service.ts";

export const W24_FORWARD_ROUTE_SUBPATH = "/w24-forward";
export const W24_FORWARD_ROUTE_PREFIX = "/superfish/api/v3/w24-forward";

export interface W24ForwardRequest {
  readonly method: string;
  readonly path: string;
  readonly isOwner: boolean;
  readonly body?: unknown;
}

export interface W24ForwardRouteResult {
  readonly status: number;
  readonly body: {
    readonly ok: boolean;
    readonly data: unknown;
    readonly error: { readonly code: string; readonly message: string } | null;
  };
}

export interface W24ForwardRoutesDeps {
  readonly forwardService: ForwardService;
}

function suffix(path: string): string | null {
  const marker = "w24-forward";
  const index = path.indexOf(marker);
  if (index < 0) return null;
  return path.slice(index + marker.length).replace(/\/+$/, "") || "/";
}

export function createW24ForwardRouter(deps: W24ForwardRoutesDeps) {
  return async (req: W24ForwardRequest): Promise<W24ForwardRouteResult> => {
    const reply = (status: number, data: unknown, error: W24ForwardRouteResult["body"]["error"] = null): W24ForwardRouteResult => ({
      status, body: { ok: error === null, data, error },
    });
    const fail = (status: number, code: string, message: string): W24ForwardRouteResult => reply(status, null, { code, message });
    const route = suffix(req.path);
    if (route === null) return fail(404, "NOT_FOUND", "没有找到对应的转发路由");
    if (req.isOwner !== true) return fail(403, "OWNER_REQUIRED", "需要宿主所有者授权后才能操作");
    const method = req.method.toUpperCase();
    try {
      if (method === "POST" && route === "/deliver") {
        if (typeof req.body !== "object" || req.body === null || Array.isArray(req.body)) {
          return fail(400, "INVALID_BODY", "请求内容格式不对");
        }
        const receipt = await deps.forwardService.deliverAsync(req.body);
        if (receipt.status === "failed" && !receipt.requestId) {
          return fail(400, "FORWARD_INVALID_INPUT", "请求内容格式不对");
        }
        return reply(200, receipt);
      }
      const match = /^\/receipts\/(.+)$/.exec(route);
      if (method === "GET" && match) {
        const requestId = decodeURIComponent(match[1]!);
        const receipt: ForwardReceipt | null = deps.forwardService.getAsyncReceipt(requestId);
        if (!receipt) return fail(404, "RECEIPT_NOT_FOUND", "还没有这条转发的回执");
        return reply(200, receipt);
      }
      return fail(404, "NOT_FOUND", "没有找到对应的转发路由");
    } catch {
      return fail(500, "FORWARD_UNAVAILABLE", "暂时无法处理转发请求");
    }
  };
}

export function createW24ForwardRouteHandler(deps: W24ForwardRoutesDeps): (rctx: RouteContext) => Promise<boolean> {
  const router = createW24ForwardRouter(deps);
  return async (rctx: RouteContext): Promise<boolean> => {
    const pathText = typeof rctx.subpath === "string" ? rctx.subpath : "";
    if (!pathText.includes("w24-forward")) return false;
    if (!rctx.requireOwner()) return true;
    let body: unknown;
    if ((rctx.method || "").toUpperCase() === "POST") {
      const parsed = await rctx.readJsonBodyOrReply();
      if (!parsed) return true;
      body = parsed.body;
    }
    const res = await router({
      method: rctx.method,
      path: pathText + (rctx.sp?.toString() ? `?${rctx.sp.toString()}` : ""),
      isOwner: true,
      ...(body === undefined ? {} : { body }),
    });
    rctx.sendJson(res.status, res.body.ok, res.body.data, res.body.error);
    return true;
  };
}

/** Alias for PM wiring: same function named `tryHandle*` in the house style. */
export const tryHandleW24ForwardRoutes = createW24ForwardRouteHandler;
