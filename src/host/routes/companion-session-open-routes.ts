/**
 * Phase II P4 — owner-only renderer bridge for the session-open ticket flow.
 *
 *   GET  /superfish/api/companion/session-open/next?waitMs=<0..25000>&windowId=<id>
 *        Long-poll (at most 25 s) for one pending request. 200 `{ request: {requestId,
 *        sessionId, expiresAt} }` or 200 `{ request: null }` on timeout.
 *   POST /superfish/api/companion/session-open/result
 *        Strict `{requestId, outcome: 'opened'|'missing'|'unavailable'|'error', windowId?}`.
 *
 * Both routes require a REAL owner peer (`ctx.peer.principal.kind === 'owner'`). Unlike most
 * owner routes they do NOT honour the offline `allowUnauthenticatedLocalOwner` seam: a window
 * action must come from an authenticated DSH renderer connection and never from a bare local
 * request. No ticket is ever returned here (the ticket died at redemption); the session id is
 * allowed only on this owner-gated route, after the ticket was exchanged.
 */
import type { RouteContext } from "../route-helpers.ts";
import {
  isSessionOpenOutcome,
  SESSION_OPEN_WINDOW_ID_RE,
} from "../session-open-tickets.ts";

const NEXT_SUBPATH = "/companion/session-open/next";
const RESULT_SUBPATH = "/companion/session-open/result";
const DEFAULT_WAIT_MS = 20_000;
const MAX_WAIT_MS = 25_000;
const MAX_BODY_BYTES = 2 * 1024;
const REQUEST_ID_RE = /^sor_[A-Za-z0-9_-]{16,64}$/;

function parseWaitMs(raw: string | null): number | null {
  if (raw === null) return DEFAULT_WAIT_MS;
  if (!/^\d{1,9}$/.test(raw)) return null;
  return Math.min(MAX_WAIT_MS, Number(raw));
}

async function handleNext(ctx: RouteContext): Promise<boolean> {
  const store = ctx.deps.sessionOpenTickets!;
  const waitMs = parseWaitMs(ctx.sp.get("waitMs"));
  if (waitMs === null) {
    ctx.sendJson(400, false, null, { code: "INVALID_WAIT_MS", message: "waitMs 必须是非负整数。" });
    return true;
  }
  const rawWindowId = ctx.sp.get("windowId");
  let windowId: string | undefined;
  if (rawWindowId !== null) {
    if (!SESSION_OPEN_WINDOW_ID_RE.test(rawWindowId)) {
      ctx.sendJson(400, false, null, { code: "INVALID_WINDOW_ID", message: "windowId 无效。" });
      return true;
    }
    windowId = rawWindowId;
  }
  const abort = new AbortController();
  const onClose = (): void => abort.abort();
  const canListen = typeof ctx.res.on === "function";
  if (canListen) ctx.res.on("close", onClose);
  try {
    const request = await store.waitForRequest({
      waitMs,
      ...(windowId !== undefined ? { windowId } : {}),
      signal: abort.signal,
    });
    ctx.sendJson(200, true, { request }, null);
  } finally {
    if (canListen && typeof ctx.res.off === "function") ctx.res.off("close", onClose);
  }
  return true;
}

async function handleResult(ctx: RouteContext): Promise<boolean> {
  const store = ctx.deps.sessionOpenTickets!;
  const read = await ctx.readJsonBody(ctx.req, MAX_BODY_BYTES);
  if (!read.ok) {
    ctx.sendJson(read.status, false, null, { code: read.code, message: read.message });
    return true;
  }
  const body = read.body;
  const keys = Object.keys(body);
  const allowed = keys.every((key) => key === "requestId" || key === "outcome" || key === "windowId");
  if (!allowed) {
    ctx.sendJson(400, false, null, { code: "INVALID_REQUEST", message: "result 请求只能包含 requestId、outcome、windowId。" });
    return true;
  }
  const requestId = body.requestId;
  const outcome = body.outcome;
  if (typeof requestId !== "string" || !REQUEST_ID_RE.test(requestId)) {
    ctx.sendJson(400, false, null, { code: "INVALID_REQUEST", message: "requestId 无效。" });
    return true;
  }
  if (!isSessionOpenOutcome(outcome)) {
    ctx.sendJson(400, false, null, { code: "INVALID_OUTCOME", message: "outcome 必须是 opened、missing、unavailable、error 之一。" });
    return true;
  }
  const windowId = body.windowId;
  if (windowId !== undefined && (typeof windowId !== "string" || !SESSION_OPEN_WINDOW_ID_RE.test(windowId))) {
    ctx.sendJson(400, false, null, { code: "INVALID_WINDOW_ID", message: "windowId 无效。" });
    return true;
  }
  const result = store.reportResult({
    requestId,
    outcome,
    ...(typeof windowId === "string" ? { windowId } : {}),
  });
  if (result.ok) {
    ctx.sendJson(200, true, { requestId, state: result.state, duplicate: result.duplicate }, null);
    return true;
  }
  if (result.code === "REQUEST_UNKNOWN") {
    ctx.sendJson(404, false, null, { code: "REQUEST_UNKNOWN", message: "该打开请求不存在或已过期。" });
  } else if (result.code === "WRONG_WINDOW") {
    ctx.sendJson(403, false, null, { code: "WRONG_WINDOW", message: "该打开请求未投递给此窗口。" });
  } else if (result.code === "REQUEST_NOT_DELIVERED") {
    ctx.sendJson(409, false, null, { code: "REQUEST_NOT_DELIVERED", message: "该打开请求尚未投递。" });
  } else {
    ctx.sendJson(409, false, null, { code: "REQUEST_ALREADY_FINAL", message: "该打开请求已有结果。" });
  }
  return true;
}

export async function tryHandleCompanionSessionOpenRoutes(ctx: RouteContext): Promise<boolean> {
  const isNext = ctx.subpath === NEXT_SUBPATH && ctx.method === "GET";
  const isResult = ctx.subpath === RESULT_SUBPATH && ctx.method === "POST";
  if (!isNext && !isResult) return false;

  // A real, verified owner peer is mandatory for a window action: the offline local-owner
  // seam (allowUnauthenticatedLocalOwner) is NOT permission to open a window.
  if (ctx.peer === undefined || !ctx.isOwner) {
    ctx.denyOwnerRequired();
    return true;
  }
  if (!ctx.deps.sessionOpenTickets) {
    ctx.sendJson(503, false, null, { code: "SESSION_OPEN_UNAVAILABLE", message: "会话打开桥尚未就绪。" });
    return true;
  }
  return isNext ? await handleNext(ctx) : await handleResult(ctx);
}
