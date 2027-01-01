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
 *
 * Agent-link direct pass-through rides the same `/deliver` route: a `to_session` body may carry
 * `agentLinkGeneration` (+ optional `agentLinkMode`). The service re-resolves the trusted binding;
 * stale/unbound/disabled/mode-drift requests become honest 409 failures and never fall back to
 * `promptSession`. `accepted` / `uncertain` / `completed` stay in the 200 receipt as data.status
 * and are cached by request id, so a retry returns the first receipt instead of sending twice.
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
  /** True when `path` already came through parseSafeSubpath (decoded once) — do not decode again. */
  readonly pathDecoded?: boolean;
  /** Aborted when the HTTP exchange ends early; forwarded to the host direct-send port. */
  readonly signal?: AbortSignal;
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
  const qIndex = path.indexOf("?");
  const pathname = qIndex >= 0 ? path.slice(0, qIndex) : path;
  const index = pathname.indexOf(marker);
  if (index < 0) return null;
  const tail = pathname.slice(index + marker.length).replace(/\/+$/, "") || "/";
  return qIndex >= 0 ? `${tail}${path.slice(qIndex)}` : tail;
}

/** Parameter-validation codes from ForwardService.validate(): these are HTTP 400, never `ok:true`. */
const FORWARD_INVALID_INPUT_CODES: ReadonlySet<string> = new Set([
  "FORWARD_INVALID_INPUT", "FORWARD_INVALID_KIND", "FORWARD_TEXT_REQUIRED",
  "FORWARD_TARGET_REQUIRED", "FORWARD_INVALID_REQUEST_ID", "FORWARD_KIND_NOT_DELIVERABLE",
]);
const FORWARD_TARGET_MISSING_CODES: ReadonlySet<string> = new Set([
  "FORWARD_TARGET_SESSION_NOT_FOUND", "FORWARD_TARGET_BOT_NOT_FOUND",
]);
/** 409 conflict family: nothing was sent, the caller must re-confirm from fresh state. */
const FORWARD_CONFLICT_MESSAGES: Readonly<Record<string, string>> = {
  FORWARD_REQUEST_CONFLICT: "相同请求编号已用于不同的目标、代次或内容，未发送",
  FORWARD_TARGET_AMBIGUOUS: "该伙伴有多个可用会话，请明确选择要发给哪一个",
  FORWARD_ABORTED: "请求已中断，未发送",
  AGENT_LINK_UNAVAILABLE: "目标会话当前不可直传（可能已停用、已解绑或无权），未发送",
  AGENT_LINK_GENERATION_MISMATCH: "目标绑定已更新或已换绑，未发送，请重新确认",
  AGENT_LINK_MODE_MISMATCH: "目标绑定模式已变化，未发送，请重新确认",
  AGENT_LINK_CONFIRMATION_REQUIRED: "目标会话已启用直传绑定，请重新选择并确认后发送",
  AGENT_LINK_REJECTED: "目标未接受本次直传，未发送",
};

export function createW24ForwardRouter(deps: W24ForwardRoutesDeps) {
  return async (req: W24ForwardRequest): Promise<W24ForwardRouteResult> => {
    const reply = (status: number, data: unknown, error: W24ForwardRouteResult["body"]["error"] = null): W24ForwardRouteResult => ({
      status, body: { ok: error === null, data, error },
    });
    const fail = (status: number, code: string, message: string): W24ForwardRouteResult => reply(status, null, { code, message });
    const routeAndQuery = suffix(req.path);
    if (routeAndQuery === null) return fail(404, "NOT_FOUND", "没有找到对应的转发路由");
    const route = routeAndQuery.split("?", 2)[0] ?? "";
    if (req.isOwner !== true) return fail(403, "OWNER_REQUIRED", "需要宿主所有者授权后才能操作");
    const method = req.method.toUpperCase();
    try {
      if (method === "POST" && route === "/deliver") {
        if (typeof req.body !== "object" || req.body === null || Array.isArray(req.body)) {
          return fail(400, "INVALID_BODY", "请求内容格式不对");
        }
        const receipt = await deps.forwardService.deliverAsync(req.body, req.signal ? { signal: req.signal } : {});
        if (receipt.status === "failed") {
          const code = receipt.error ?? "FORWARD_DELIVERY_FAILED";
          if (FORWARD_INVALID_INPUT_CODES.has(code)) {
            return fail(400, code, "请求内容格式不对");
          }
          if (FORWARD_TARGET_MISSING_CODES.has(code)) {
            return fail(404, code, "没有找到要转发的目标");
          }
          if (code === "FORWARD_DELIVERY_PORT_NOT_CONFIGURED" || code === "AGENT_LINK_PORT_NOT_CONFIGURED") {
            return fail(503, code, code === "AGENT_LINK_PORT_NOT_CONFIGURED" ? "直传端口未配置" : "转发投递端口未配置");
          }
          const conflictMessage = FORWARD_CONFLICT_MESSAGES[code];
          if (conflictMessage) {
            return fail(409, code, conflictMessage);
          }
          return fail(502, code, "投递未完成");
        }
        return reply(200, receipt);
      }
      const match = /^\/receipts\/(.+)$/.exec(route);
      if (method === "GET" && match) {
        // rctx.subpath was decoded once by parseSafeSubpath (pathDecoded=true) — do not
        // decode a second time. A direct pure-router caller may still pass an encoded id.
        let requestId = match[1]!;
        if (req.pathDecoded !== true) {
          try { requestId = decodeURIComponent(requestId); } catch { /* keep raw */ }
        }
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
    // Forward an early HTTP disconnect to the direct-send port (the timed-out/aborted attempt then
    // resolves as an honest `uncertain` receipt instead of being reported as delivered).
    const controller = new AbortController();
    const abort = (): void => {
      try { controller.abort(); } catch { /* already aborted */ }
    };
    const attachAbort = (target: unknown, event: string): (() => void) => {
      const like = target as {
        once?: (type: string, listener: () => void) => void;
        off?: (type: string, listener: () => void) => void;
        removeListener?: (type: string, listener: () => void) => void;
      } | null;
      if (!like || typeof like.once !== "function") return () => {};
      try { like.once(event, abort); } catch { return () => {}; }
      return () => {
        try {
          if (typeof like.off === "function") like.off(event, abort);
          else if (typeof like.removeListener === "function") like.removeListener(event, abort);
        } catch { /* best effort */ }
      };
    };
    const detachReq = attachAbort(rctx.req, "aborted");
    const detachRes = attachAbort(rctx.res, "close");
    try {
      const res = await router({
        method: rctx.method,
        path: pathText + (rctx.sp?.toString() ? `?${rctx.sp.toString()}` : ""),
        isOwner: true,
        pathDecoded: true,
        signal: controller.signal,
        ...(body === undefined ? {} : { body }),
      });
      rctx.sendJson(res.status, res.body.ok, res.body.data, res.body.error);
      return true;
    } finally {
      detachReq();
      detachRes();
    }
  };
}

/** Alias for PM wiring: same function named `tryHandle*` in the house style. */
export const tryHandleW24ForwardRoutes = createW24ForwardRouteHandler;
