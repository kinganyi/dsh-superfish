/**
 * Owner-authenticated self-revision suggestion routes (Phase 2 P2, self growth).
 *
 *   GET  /superfish/api/companion/self/suggestions?limit=…
 *   POST /superfish/api/companion/self/suggestions/extract  {threadId}
 *   POST /superfish/api/companion/self/suggestions/review   {suggestionId,decision}
 *
 * All three are behind `ctx.requireOwner()` FIRST: pet / guest / missing peer and pairing
 * bearer tokens get 403 with zero write and zero model call. No response carries companion
 * ids, dedupe keys, storage text, provider errors or suggestion text outside the safe pending
 * view. Disabled runtime (no suggestion service) answers 404 for every route under this prefix.
 */
import {
  companionSelfSuggestionErrorMessage,
  companionSelfSuggestionErrorStatus,
} from "../../domain/companion-self-suggestion.ts";
import type { CompanionSelfSuggestionService } from "../../app/companion-self-suggestion-service.ts";
import type { DomainResult } from "../../domain/types.ts";
import { SAFE_ID_RE, type RouteContext } from "../route-helpers.ts";
import { isPlainRecord, openRequestAbortScope, parsePageInteger } from "./companion-request.ts";

const SELF_SUGGESTION_ROUTE_PREFIX = "/companion/self/suggestions";
const SELF_SUGGESTION_EXTRACT_ROUTE = `${SELF_SUGGESTION_ROUTE_PREFIX}/extract`;
const SELF_SUGGESTION_REVIEW_ROUTE = `${SELF_SUGGESTION_ROUTE_PREFIX}/review`;
const MAX_SELF_SUGGESTION_BODY_BYTES = 4 * 1024;
const MAX_SUGGESTION_LIMIT = 50;
const EXTRACT_BODY_KEYS = new Set(["threadId"]);
const REVIEW_BODY_KEYS = new Set(["suggestionId", "decision"]);

function suggestionInvalid(ctx: RouteContext): true {
  ctx.sendJson(400, false, null, {
    code: "SELF_SUGGESTION_INVALID",
    message: companionSelfSuggestionErrorMessage("SELF_SUGGESTION_INVALID"),
  });
  return true;
}

function sendSuggestionResult<T>(ctx: RouteContext, result: DomainResult<T>, review = false): true {
  if (result.ok) {
    ctx.sendJson(200, true, result.data, null);
    return true;
  }
  let status = companionSelfSuggestionErrorStatus(result.code);
  // Review state conflicts (already decided / invalidated) use 409 SELF_SUGGESTION_INVALID.
  if (review && result.code === "SELF_SUGGESTION_INVALID") status = 409;
  ctx.sendJson(status, false, null, {
    code: result.code,
    message: companionSelfSuggestionErrorMessage(result.code),
  });
  return true;
}

export async function tryHandleCompanionSelfSuggestionRoutes(ctx: RouteContext): Promise<boolean> {
  const { method, subpath, res, deps } = ctx;
  if (subpath !== SELF_SUGGESTION_ROUTE_PREFIX && !subpath.startsWith(`${SELF_SUGGESTION_ROUTE_PREFIX}/`)) return false;
  if (!ctx.requireOwner()) return true;

  const service: CompanionSelfSuggestionService | undefined = deps.companionSelfSuggestionService;
  if (!service) {
    ctx.sendJson(404, false, null, {
      code: "COMPANION_SELF_SUGGESTION_DISABLED",
      message: companionSelfSuggestionErrorMessage("COMPANION_SELF_SUGGESTION_DISABLED"),
    });
    return true;
  }

  try {
    if (method === "GET") {
      if (subpath !== SELF_SUGGESTION_ROUTE_PREFIX) return false;
      if (res.destroyed) return true;
      let limit: number | undefined;
      for (const key of ctx.sp.keys()) {
        if (key !== "limit") return suggestionInvalid(ctx);
        if (ctx.sp.getAll(key).length !== 1) return suggestionInvalid(ctx);
        const raw = ctx.sp.get(key) ?? "";
        const value = parsePageInteger(raw);
        if (value === null || value < 1 || value > MAX_SUGGESTION_LIMIT) return suggestionInvalid(ctx);
        limit = value;
      }
      return sendSuggestionResult(ctx, service.listSuggestions(limit === undefined ? {} : { limit }));
    }

    if (method !== "POST") return false;

    if (subpath === SELF_SUGGESTION_EXTRACT_ROUTE) {
      const parsed = await ctx.readJsonBodyOrReply(MAX_SELF_SUGGESTION_BODY_BYTES);
      if (!parsed) return true;
      if (!isPlainRecord(parsed.body)) return suggestionInvalid(ctx);
      for (const key of Object.keys(parsed.body)) {
        if (!EXTRACT_BODY_KEYS.has(key)) return suggestionInvalid(ctx);
      }
      const threadId = parsed.body.threadId;
      if (typeof threadId !== "string" || !SAFE_ID_RE.test(threadId)) return suggestionInvalid(ctx);

      const { signal, cleanup } = openRequestAbortScope(ctx.req, res);
      try {
        const result = await service.extract(threadId, { signal });
        if (signal.aborted || res.destroyed) return true;
        return sendSuggestionResult(ctx, result);
      } finally {
        cleanup();
      }
    }

    if (subpath === SELF_SUGGESTION_REVIEW_ROUTE) {
      const parsed = await ctx.readJsonBodyOrReply(MAX_SELF_SUGGESTION_BODY_BYTES);
      if (!parsed) return true;
      if (!isPlainRecord(parsed.body)) return suggestionInvalid(ctx);
      for (const key of Object.keys(parsed.body)) {
        if (!REVIEW_BODY_KEYS.has(key)) return suggestionInvalid(ctx);
      }
      const suggestionId = parsed.body.suggestionId;
      const decision = parsed.body.decision;
      if (typeof suggestionId !== "string" || !SAFE_ID_RE.test(suggestionId)) return suggestionInvalid(ctx);
      if (decision !== "accept" && decision !== "dismiss") return suggestionInvalid(ctx);
      return sendSuggestionResult(ctx, service.review(suggestionId, decision), true);
    }

    return false;
  } catch {
    if (!res.destroyed) {
      ctx.sendJson(500, false, null, {
        code: "COMPANION_SELF_SUGGESTION_ERROR",
        message: companionSelfSuggestionErrorMessage("COMPANION_SELF_SUGGESTION_ERROR"),
      });
    }
    return true;
  }
}
