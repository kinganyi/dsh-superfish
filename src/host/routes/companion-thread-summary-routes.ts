/**
 * Owner-authenticated manual thread-summary routes (Phase 2 P2).
 *
 * Mounted under the existing panel prefix (default `/superfish/api`):
 *   GET  /companion/thread-summary?threadId=…&limit=…&offset=…
 *        -> safe snapshot: active usable summary, effective current (active/retired/stale),
 *           staleReason, newest-first history page (limit 1..20, offset >= 0) and limits.
 *   POST /companion/thread-summary/refresh  body { threadId, force? }
 *        -> manually summarize one existing thread. Never automatic; only this explicit call
 *           may invoke the model. Returns { summary, generated, reason? }.
 *
 * Every route sits behind `requireOwner()`: the owner identity comes only from the authenticated
 * host peer (`peer.principal.kind === "owner"`) / explicit local-owner test seam. Desktop
 * presence / pairing bearer tokens never authenticate this module. No response contains the
 * internal owner id, SQL/storage text, provider errors, message text or secrets; `sendJson`
 * sets `cache-control: no-store` and `x-content-type-options: nosniff` on every response.
 *
 * Manual refresh only: no ask/commit path calls this service. Client disconnect aborts the
 * in-flight provider stream and the service refuses to record a cancelled result. There is no
 * automatic retry and no background ModelRun ledger entry in this slice (modelRunId stays null).
 */
import {
  companionThreadSummaryErrorMessage,
  companionThreadSummaryErrorStatus,
  type CompanionThreadSummaryService,
} from "../../app/companion-thread-summary-service.ts";
import type { DomainResult } from "../../domain/types.ts";
import type { RouteContext } from "../route-helpers.ts";

const SUMMARY_ROUTE_PREFIX = "/companion/thread-summary";
const SUMMARY_REFRESH_ROUTE = `${SUMMARY_ROUTE_PREFIX}/refresh`;
const MAX_SUMMARY_BODY_BYTES = 16 * 1024;
const THREAD_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const DEDICATED_INTEGER = /^(?:0|[1-9]\d{0,6})$/;
const MAX_HISTORY_LIMIT = 20;

function sendResult<T>(ctx: RouteContext, result: DomainResult<T>, okStatus = 200): true {
  if (result.ok) {
    ctx.sendJson(okStatus, true, result.data, null);
    return true;
  }
  ctx.sendJson(
    companionThreadSummaryErrorStatus(result.code),
    false,
    null,
    { code: result.code, message: companionThreadSummaryErrorMessage(result.code) },
  );
  return true;
}

function invalid(ctx: RouteContext): true {
  ctx.sendJson(400, false, null, {
    code: "SUMMARY_INVALID",
    message: companionThreadSummaryErrorMessage("SUMMARY_INVALID"),
  });
  return true;
}

/** Attach one listener when the target supports it; returns an idempotent detach function. */
function attach(target: unknown, event: string, listener: () => void): () => void {
  if (typeof target !== "object" || target === null) return () => {};
  const record = target as Record<string, unknown>;
  if (typeof record.on !== "function") return () => {};
  try {
    record.on.call(target, event, listener);
  } catch {
    return () => {};
  }
  return () => {
    try {
      const off = (target as Record<string, unknown>).off;
      if (typeof off === "function") off.call(target, event, listener);
    } catch {
      /* detaching a listener is best effort */
    }
  };
}

export async function tryHandleCompanionThreadSummaryRoutes(ctx: RouteContext): Promise<boolean> {
  const { method, subpath, res, deps } = ctx;
  if (subpath !== SUMMARY_ROUTE_PREFIX && !subpath.startsWith(`${SUMMARY_ROUTE_PREFIX}/`)) return false;
  if (!ctx.requireOwner()) return true;

  const service: CompanionThreadSummaryService | undefined = deps.companionThreadSummaryService;
  if (!service) {
    ctx.sendJson(404, false, null, {
      code: "COMPANION_THREAD_SUMMARY_DISABLED",
      message: companionThreadSummaryErrorMessage("COMPANION_THREAD_SUMMARY_DISABLED"),
    });
    return true;
  }

  try {
    if (method === "GET") {
      if (subpath !== SUMMARY_ROUTE_PREFIX) return false;
      if (res.destroyed) return true;
      let threadId: string | undefined;
      let limit: number | undefined;
      let offset: number | undefined;
      for (const key of ctx.sp.keys()) {
        if (key !== "threadId" && key !== "limit" && key !== "offset") return invalid(ctx);
        if (ctx.sp.getAll(key).length !== 1) return invalid(ctx);
        const raw = ctx.sp.get(key) ?? "";
        if (key === "threadId") {
          if (!THREAD_ID_RE.test(raw)) return invalid(ctx);
          threadId = raw;
          continue;
        }
        if (!DEDICATED_INTEGER.test(raw)) return invalid(ctx);
        const value = Number(raw);
        if (!Number.isSafeInteger(value)) return invalid(ctx);
        if (key === "limit") {
          if (value < 1 || value > MAX_HISTORY_LIMIT) return invalid(ctx);
          limit = value;
        } else {
          offset = value;
        }
      }
      if (threadId === undefined) return invalid(ctx);
      return sendResult(ctx, service.snapshot(threadId, {
        ...(limit !== undefined ? { limit } : {}),
        ...(offset !== undefined ? { offset } : {}),
      }));
    }
    if (method !== "POST") return false;
    if (subpath !== SUMMARY_REFRESH_ROUTE) return false;

    const parsed = await ctx.readJsonBodyOrReply(MAX_SUMMARY_BODY_BYTES);
    if (!parsed) return true;
    const body = parsed.body;
    for (const key of Object.keys(body)) {
      if (key !== "threadId" && key !== "force") return invalid(ctx);
    }
    if (typeof body.threadId !== "string" || !THREAD_ID_RE.test(body.threadId)) return invalid(ctx);
    if (body.force !== undefined && typeof body.force !== "boolean") return invalid(ctx);
    const force = body.force === true;
    const threadId = body.threadId;

    const controller = new AbortController();
    // The client may already be gone by the time the body is read: abort before any model call.
    if (res.destroyed || (res as { readonly writableEnded?: boolean }).writableEnded === true) {
      controller.abort();
    }
    const onAborted = () => controller.abort();
    const onClose = () => {
      // A normal `res.end()` happens after the handler returns and listeners are detached; any
      // close observed here while the response has not ended means the client went away.
      if ((res as { readonly writableEnded?: boolean }).writableEnded !== true) controller.abort();
    };
    const detachReq = attach(ctx.req, "aborted", onAborted);
    const detachRes = attach(res, "close", onClose);
    try {
      const result = await service.summarizeThread(threadId, {
        ...(force ? { force: true } : {}),
        signal: controller.signal,
      });
      // Never answer a cancelled request as success; a closed response must not be written to.
      if (controller.signal.aborted || res.destroyed) return true;
      return sendResult(ctx, result);
    } finally {
      detachReq();
      detachRes();
    }
  } catch {
    if (!res.destroyed) {
      ctx.sendJson(500, false, null, {
        code: "COMPANION_THREAD_SUMMARY_ERROR",
        message: companionThreadSummaryErrorMessage("COMPANION_THREAD_SUMMARY_ERROR"),
      });
    }
    return true;
  }
}
