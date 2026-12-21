/**
 * Owner-authenticated tool-capability configuration routes (Phase II P3).
 *
 * Mounted under the existing panel prefix (default `/superfish/api`):
 *   GET  /companion/tool-capabilities
 *        -> safe snapshot: capabilities[] (with optional latest ownerConfig) + limits.
 *   GET  /companion/tool-capabilities/history?capabilityId=…&limit=…&offset=…
 *        -> owner-policy version page (read-only, newest first, limit 1..50).
 *   GET  /companion/tool-capabilities/audit?capabilityId=…&limit=…&offset=…
 *        -> append-only register/configure audit page (read-only, limit 1..50).
 *   POST /companion/tool-capabilities/owner/configure
 *        body { capabilityId, enabled, allowAuto?, allowedScopes?, budget?, expiresAt?, note?,
 *               expectedConfigVersion? }
 *        -> append one owner policy version; returns { capability, ownerConfig }.
 *
 * Every route sits behind `requireOwner()`: the owner identity comes only from the authenticated
 * host peer (`peer.principal.kind === "owner"`) / explicit local-owner test seam. Desktop presence
 * / pairing bearer tokens never authenticate this module and the body can never choose the owner,
 * actor, risk floor, approval or version. No route registers manifests, discovers tools, issues
 * grants or invokes anything. `sendJson` sets `cache-control: no-store` and
 * `x-content-type-options: nosniff` on every response; errors carry fixed safe messages only.
 */
import {
  COMPANION_TOOL_CAPABILITIES_PAGE,
  companionCapabilityErrorMessage,
  companionCapabilityErrorStatus,
  type CompanionCapabilityPageOptions,
  type CompanionToolCapabilitiesService,
} from "../../app/companion-tool-capabilities-service.ts";
import type { DomainResult } from "../../domain/types.ts";
import type { RouteContext } from "../route-helpers.ts";

const ROUTE_PREFIX = "/companion/tool-capabilities";
const MAX_CAPABILITY_BODY_BYTES = 16 * 1024;
const CAPABILITY_ID_RE = /^cp_[A-Za-z0-9_-]{1,125}$/;
const NON_NEGATIVE_INTEGER = /^(?:0|[1-9]\d{0,6})$/;

function sendResult<T>(ctx: RouteContext, result: DomainResult<T>, okStatus = 200): true {
  if (result.ok) {
    ctx.sendJson(okStatus, true, result.data, null);
    return true;
  }
  ctx.sendJson(
    companionCapabilityErrorStatus(result.code),
    false,
    null,
    { code: result.code, message: companionCapabilityErrorMessage(result.code) },
  );
  return true;
}

function invalid(ctx: RouteContext): true {
  ctx.sendJson(400, false, null, {
    code: "CAPABILITY_INVALID",
    message: companionCapabilityErrorMessage("CAPABILITY_INVALID"),
  });
  return true;
}

interface ParsedPageQuery {
  readonly capabilityId?: string;
  readonly limit: number;
  readonly offset: number;
}

/**
 * Strict query parsing: only capabilityId / limit / offset, once each. limit must be an integer
 * in 1..50; offset >= 0; capabilityId must look like a canonical capability id. history requires
 * capabilityId, audit accepts it as an optional filter.
 */
function parsePageQuery(ctx: RouteContext, requireCapabilityId: boolean): ParsedPageQuery | null {
  let capabilityId: string | undefined;
  let limit: number = COMPANION_TOOL_CAPABILITIES_PAGE.defaultLimit;
  let offset = 0;
  for (const key of ctx.sp.keys()) {
    if (key !== "capabilityId" && key !== "limit" && key !== "offset") return null;
    const values = ctx.sp.getAll(key);
    if (values.length !== 1) return null;
    const raw = values[0] ?? "";
    if (key === "capabilityId") {
      if (!CAPABILITY_ID_RE.test(raw)) return null;
      capabilityId = raw;
      continue;
    }
    if (!NON_NEGATIVE_INTEGER.test(raw)) return null;
    const value = Number(raw);
    if (!Number.isSafeInteger(value)) return null;
    if (key === "limit") {
      if (value < 1 || value > COMPANION_TOOL_CAPABILITIES_PAGE.maxLimit) return null;
      limit = value;
    } else {
      offset = value;
    }
  }
  if (requireCapabilityId && capabilityId === undefined) return null;
  return { ...(capabilityId !== undefined ? { capabilityId } : {}), limit, offset };
}

export async function tryHandleCompanionToolCapabilitiesRoutes(ctx: RouteContext): Promise<boolean> {
  const { method, subpath, res, deps } = ctx;
  if (subpath !== ROUTE_PREFIX && !subpath.startsWith(`${ROUTE_PREFIX}/`)) return false;
  if (!ctx.requireOwner()) return true;

  const service: CompanionToolCapabilitiesService | undefined = deps.companionToolCapabilitiesService;
  if (!service) {
    ctx.sendJson(404, false, null, {
      code: "COMPANION_CAPABILITY_DISABLED",
      message: companionCapabilityErrorMessage("COMPANION_CAPABILITY_DISABLED"),
    });
    return true;
  }

  try {
    if (method === "GET") {
      if (res.destroyed) return true;
      if (subpath === ROUTE_PREFIX) return sendResult(ctx, service.snapshot());
      if (subpath === `${ROUTE_PREFIX}/history`) {
        const query = parsePageQuery(ctx, true);
        if (!query) return invalid(ctx);
        const page: CompanionCapabilityPageOptions = { limit: query.limit, offset: query.offset };
        return sendResult(ctx, service.history(query.capabilityId!, page));
      }
      if (subpath === `${ROUTE_PREFIX}/audit`) {
        const query = parsePageQuery(ctx, false);
        if (!query) return invalid(ctx);
        return sendResult(ctx, service.audit({
          ...(query.capabilityId !== undefined ? { capabilityId: query.capabilityId } : {}),
          limit: query.limit,
          offset: query.offset,
        }));
      }
      return false;
    }
    if (method !== "POST") return false;
    if (subpath !== `${ROUTE_PREFIX}/owner/configure`) return false;

    const parsed = await ctx.readJsonBodyOrReply(MAX_CAPABILITY_BODY_BYTES);
    if (!parsed) return true;
    return sendResult(ctx, service.configure(parsed.body));
  } catch {
    if (!res.destroyed) {
      ctx.sendJson(500, false, null, {
        code: "COMPANION_CAPABILITY_ERROR",
        message: companionCapabilityErrorMessage("COMPANION_CAPABILITY_ERROR"),
      });
    }
    return true;
  }
}
