/**
 * Owner-authenticated home routes for Companion core memory (Phase2 P2).
 *
 * Mounted under the existing panel prefix (default `/superfish/api`):
 *   GET  /companion/core-memory                      -> safe snapshot (active / pending / history / limits / binding)
 *   POST /companion/core-memory/owner/create         -> { category, text, sourceRefs? } -> 201 active entry
 *   POST /companion/core-memory/owner/replace        -> { supersedesId, category, text, sourceRefs? } -> 201 new active
 *   POST /companion/core-memory/owner/retire         -> { id, note? } -> retired entry
 *   POST /companion/core-memory/capabilities/issue   -> { action, targetId, targetRevision, ttlSeconds?, supersedesId? }
 *   POST /companion/core-memory/capabilities/act     -> { capabilityToken, action, targetId, targetRevision, supersedesId?, note? }
 *
 * Every route sits behind `requireOwner()`: the owner identity comes only from the authenticated
 * host peer (`peer.principal.kind === "owner"`) or the explicit local-owner test seam. Desktop
 * presence / pairing bearer tokens are never accepted as owner authentication. The owner id is
 * fixed by the bound service; no body field can choose it.
 *
 * `sendJson` sets `cache-control: no-store` on every response (including errors). Error bodies
 * carry a fixed safe message and never echo tokens, token hashes, raw store/SQL text or body.
 * Only the single `capabilities/issue` response contains a one-time plaintext capability token.
 */
import {
  companionCoreMemoryErrorMessage,
  companionCoreMemoryErrorStatus,
} from "../../app/companion-core-memory-service.ts";
import type { DomainResult } from "../../domain/types.ts";
import type { RouteContext } from "../route-helpers.ts";

const CORE_MEMORY_ROUTE_PREFIX = "/companion/core-memory";
const MAX_CORE_MEMORY_BODY_BYTES = 64 * 1024;
const DEDICATED_INTEGER = /^(?:0|[1-9]\d{0,6})$/;

function sendResult<T>(ctx: RouteContext, result: DomainResult<T>, okStatus = 200): true {
  if (result.ok) {
    ctx.sendJson(okStatus, true, result.data, null);
    return true;
  }
  ctx.sendJson(
    companionCoreMemoryErrorStatus(result.code),
    false,
    null,
    { code: result.code, message: companionCoreMemoryErrorMessage(result.code) },
  );
  return true;
}

function invalidQuery(ctx: RouteContext): true {
  ctx.sendJson(400, false, null, {
    code: "CORE_MEMORY_INVALID",
    message: companionCoreMemoryErrorMessage("CORE_MEMORY_INVALID"),
  });
  return true;
}

export async function tryHandleCompanionCoreMemoryRoutes(ctx: RouteContext): Promise<boolean> {
  const { method, subpath, res, deps } = ctx;
  if (subpath !== CORE_MEMORY_ROUTE_PREFIX && !subpath.startsWith(`${CORE_MEMORY_ROUTE_PREFIX}/`)) return false;
  if (!ctx.requireOwner()) return true;

  const service = deps.companionCoreMemoryService;
  if (!service) {
    ctx.sendJson(404, false, null, {
      code: "COMPANION_CORE_MEMORY_DISABLED",
      message: companionCoreMemoryErrorMessage("COMPANION_CORE_MEMORY_DISABLED"),
    });
    return true;
  }

  try {
    if (method === "GET") {
      if (subpath !== CORE_MEMORY_ROUTE_PREFIX) return false;
      if (res.destroyed) return true;
      // History pagination: only `limit` and `offset` are accepted, once each, as decimal ints.
      const query: { limit?: number; offset?: number } = {};
      for (const key of ctx.sp.keys()) {
        if (key !== "limit" && key !== "offset") return invalidQuery(ctx);
        if (ctx.sp.getAll(key).length !== 1) return invalidQuery(ctx);
        const raw = ctx.sp.get(key) ?? "";
        if (!DEDICATED_INTEGER.test(raw)) return invalidQuery(ctx);
        const value = Number(raw);
        if (!Number.isSafeInteger(value)) return invalidQuery(ctx);
        if (key === "limit") query.limit = value;
        else query.offset = value;
      }
      return sendResult(ctx, service.snapshot(query));
    }
    if (method !== "POST") return false;

    let handler: ((body: Record<string, unknown>) => DomainResult<unknown>) | undefined;
    let okStatus = 200;
    switch (subpath) {
      case `${CORE_MEMORY_ROUTE_PREFIX}/owner/create`:
        handler = (body) => service.createEntry(body);
        okStatus = 201;
        break;
      case `${CORE_MEMORY_ROUTE_PREFIX}/owner/replace`:
        handler = (body) => service.replaceEntry(body);
        okStatus = 201;
        break;
      case `${CORE_MEMORY_ROUTE_PREFIX}/owner/retire`:
        handler = (body) => service.retireEntry(body);
        break;
      case `${CORE_MEMORY_ROUTE_PREFIX}/capabilities/issue`:
        handler = (body) => service.issueCapability(body);
        break;
      case `${CORE_MEMORY_ROUTE_PREFIX}/capabilities/act`:
        handler = (body) => service.act(body);
        break;
      default:
        return false;
    }
    const parsed = await ctx.readJsonBodyOrReply(MAX_CORE_MEMORY_BODY_BYTES);
    if (!parsed) return true;
    return sendResult(ctx, handler(parsed.body), okStatus);
  } catch {
    if (!res.destroyed) {
      ctx.sendJson(500, false, null, {
        code: "COMPANION_CORE_MEMORY_ERROR",
        message: companionCoreMemoryErrorMessage("COMPANION_CORE_MEMORY_ERROR"),
      });
    }
    return true;
  }
}
