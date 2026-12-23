/**
 * Owner-authenticated summary-candidate routes (Phase 2 P2, episodic summary growth).
 *
 *   GET  /superfish/api/companion/thread-summary/candidates?threadId=…&limit=…
 *   POST /superfish/api/companion/thread-summary/candidates/extract  {threadId}
 *   POST /superfish/api/companion/thread-summary/candidates/review   {candidateId,decision}
 *
 * All three are behind `ctx.requireOwner()` FIRST: pet / guest / missing peer and pairing
 * bearer tokens get 403 with zero write and zero model call. No response carries owner ids,
 * storage text, provider errors or candidate text outside the safe pending view. Disabled
 * runtime (no candidate service) answers 404 for every route under this prefix.
 */
import {
  companionSummaryCandidateErrorMessage,
  companionSummaryCandidateErrorStatus,
} from "../../domain/companion-summary-candidate.ts";
import type { CompanionSummaryCandidateService } from "../../app/companion-summary-candidate-service.ts";
import type { DomainResult } from "../../domain/types.ts";
import type { RouteContext } from "../route-helpers.ts";

const CANDIDATE_ROUTE_PREFIX = "/companion/thread-summary/candidates";
const CANDIDATE_EXTRACT_ROUTE = `${CANDIDATE_ROUTE_PREFIX}/extract`;
const CANDIDATE_REVIEW_ROUTE = `${CANDIDATE_ROUTE_PREFIX}/review`;
const MAX_CANDIDATE_BODY_BYTES = 4 * 1024;
const THREAD_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const CANDIDATE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const DEDICATED_INTEGER = /^(?:0|[1-9]\d{0,6})$/;
const MAX_CANDIDATE_LIMIT = 50;
const EXTRACT_BODY_KEYS = new Set(["threadId"]);
const REVIEW_BODY_KEYS = new Set(["candidateId", "decision"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function candidateInvalid(ctx: RouteContext): true {
  ctx.sendJson(400, false, null, {
    code: "CANDIDATE_INVALID",
    message: companionSummaryCandidateErrorMessage("CANDIDATE_INVALID"),
  });
  return true;
}

function sendCandidateResult<T>(ctx: RouteContext, result: DomainResult<T>, review = false): true {
  if (result.ok) {
    ctx.sendJson(200, true, result.data, null);
    return true;
  }
  let status = companionSummaryCandidateErrorStatus(result.code);
  // Review state conflicts (already decided / invalidated) use 409 CANDIDATE_INVALID.
  if (review && result.code === "CANDIDATE_INVALID") status = 409;
  ctx.sendJson(status, false, null, {
    code: result.code,
    message: companionSummaryCandidateErrorMessage(result.code),
  });
  return true;
}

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

export async function tryHandleCompanionSummaryCandidateRoutes(ctx: RouteContext): Promise<boolean> {
  const { method, subpath, res, deps } = ctx;
  if (subpath !== CANDIDATE_ROUTE_PREFIX && !subpath.startsWith(`${CANDIDATE_ROUTE_PREFIX}/`)) return false;
  if (!ctx.requireOwner()) return true;

  const service: CompanionSummaryCandidateService | undefined = deps.companionSummaryCandidateService;
  if (!service) {
    ctx.sendJson(404, false, null, {
      code: "COMPANION_SUMMARY_CANDIDATE_DISABLED",
      message: companionSummaryCandidateErrorMessage("COMPANION_SUMMARY_CANDIDATE_DISABLED"),
    });
    return true;
  }

  try {
    if (method === "GET") {
      if (subpath !== CANDIDATE_ROUTE_PREFIX) return false;
      if (res.destroyed) return true;
      let threadId: string | undefined;
      let limit: number | undefined;
      for (const key of ctx.sp.keys()) {
        if (key !== "threadId" && key !== "limit") return candidateInvalid(ctx);
        if (ctx.sp.getAll(key).length !== 1) return candidateInvalid(ctx);
        const raw = ctx.sp.get(key) ?? "";
        if (key === "threadId") {
          if (!THREAD_ID_RE.test(raw)) return candidateInvalid(ctx);
          threadId = raw;
          continue;
        }
        if (!DEDICATED_INTEGER.test(raw)) return candidateInvalid(ctx);
        const value = Number(raw);
        if (!Number.isSafeInteger(value) || value < 1 || value > MAX_CANDIDATE_LIMIT) return candidateInvalid(ctx);
        limit = value;
      }
      if (threadId === undefined) return candidateInvalid(ctx);
      return sendCandidateResult(ctx, service.listCandidates(threadId, limit === undefined ? {} : { limit }));
    }

    if (method !== "POST") return false;

    if (subpath === CANDIDATE_EXTRACT_ROUTE) {
      const parsed = await ctx.readJsonBodyOrReply(MAX_CANDIDATE_BODY_BYTES);
      if (!parsed) return true;
      if (!isPlainRecord(parsed.body)) return candidateInvalid(ctx);
      for (const key of Object.keys(parsed.body)) {
        if (!EXTRACT_BODY_KEYS.has(key)) return candidateInvalid(ctx);
      }
      const threadId = parsed.body.threadId;
      if (typeof threadId !== "string" || !THREAD_ID_RE.test(threadId)) return candidateInvalid(ctx);

      const controller = new AbortController();
      if (res.destroyed || (res as { readonly writableEnded?: boolean }).writableEnded === true) {
        controller.abort();
      }
      const onAborted = () => controller.abort();
      const onClose = () => {
        if ((res as { readonly writableEnded?: boolean }).writableEnded !== true) controller.abort();
      };
      const detachReq = attach(ctx.req, "aborted", onAborted);
      const detachRes = attach(res, "close", onClose);
      try {
        const result = await service.extract(threadId, { signal: controller.signal });
        if (controller.signal.aborted || res.destroyed) return true;
        return sendCandidateResult(ctx, result);
      } finally {
        detachReq();
        detachRes();
      }
    }

    if (subpath === CANDIDATE_REVIEW_ROUTE) {
      const parsed = await ctx.readJsonBodyOrReply(MAX_CANDIDATE_BODY_BYTES);
      if (!parsed) return true;
      if (!isPlainRecord(parsed.body)) return candidateInvalid(ctx);
      for (const key of Object.keys(parsed.body)) {
        if (!REVIEW_BODY_KEYS.has(key)) return candidateInvalid(ctx);
      }
      const candidateId = parsed.body.candidateId;
      const decision = parsed.body.decision;
      if (typeof candidateId !== "string" || !CANDIDATE_ID_RE.test(candidateId)) return candidateInvalid(ctx);
      if (decision !== "accept" && decision !== "reject") return candidateInvalid(ctx);
      return sendCandidateResult(ctx, service.review(candidateId, decision), true);
    }

    return false;
  } catch {
    if (!res.destroyed) {
      ctx.sendJson(500, false, null, {
        code: "COMPANION_SUMMARY_CANDIDATE_ERROR",
        message: companionSummaryCandidateErrorMessage("COMPANION_SUMMARY_CANDIDATE_ERROR"),
      });
    }
    return true;
  }
}
