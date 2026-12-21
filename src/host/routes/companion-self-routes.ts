/**
 * Owner-authenticated home routes for Companion self revisions (Gate1 P1-1).
 *
 * Mounted under the existing panel prefix (default `/superfish/api`):
 *   GET  /companion/self                          -> safe snapshot (never tokens/hashes)
 *   POST /companion/self/drafts                   -> create inert owner draft
 *   POST /companion/self/capabilities/issue       -> issue one short-lived bound capability
 *   POST /companion/self/capabilities/act         -> consume capability, then apply transition
 *
 * Every route is behind `requireOwner()`: the owner identity comes only from the authenticated
 * host peer (`peer.principal.kind === "owner"`) / existing local-owner test seam. Desktop
 * presence bearer tokens and pairing tokens never reach this route module and are not accepted
 * as owner authentication. Unknown self paths or methods are not claimed here.
 *
 * No response contains a capability token except the single issue response; `sendJson` sets
 * `cache-control: no-store` on every envelope. Error bodies use fixed safe messages and never
 * echo the token, token hash or raw storage error text.
 */
import {
  companionSelfErrorMessage,
  companionSelfErrorStatus,
} from "../../app/companion-self-service.ts";
import type { DomainResult } from "../../domain/types.ts";
import type { RouteContext } from "../route-helpers.ts";

const SELF_ROUTE_PREFIX = "/companion/self";
const MAX_SELF_BODY_BYTES = 64 * 1024;

function sendResult<T>(ctx: RouteContext, result: DomainResult<T>, okStatus = 200): true {
  if (result.ok) {
    ctx.sendJson(okStatus, true, result.data, null);
    return true;
  }
  ctx.sendJson(
    companionSelfErrorStatus(result.code),
    false,
    null,
    { code: result.code, message: companionSelfErrorMessage(result.code) },
  );
  return true;
}

export async function tryHandleCompanionSelfRoutes(ctx: RouteContext): Promise<boolean> {
  const { method, subpath, res, deps } = ctx;
  if (subpath !== SELF_ROUTE_PREFIX && !subpath.startsWith(`${SELF_ROUTE_PREFIX}/`)) return false;
  if (!ctx.requireOwner()) return true;

  const service = deps.companionSelf;
  if (!service) {
    ctx.sendJson(404, false, null, {
      code: "COMPANION_SELF_DISABLED",
      message: companionSelfErrorMessage("COMPANION_SELF_DISABLED"),
    });
    return true;
  }

  try {
    if (method === "GET") {
      if (subpath === "/companion/self") {
        if (res.destroyed) return true;
        ctx.sendJson(200, true, service.snapshot(), null);
        return true;
      }
      return false;
    }
    if (method !== "POST") return false;
    if (
      subpath !== "/companion/self/drafts"
      && subpath !== "/companion/self/capabilities/issue"
      && subpath !== "/companion/self/capabilities/act"
    ) {
      return false;
    }
    const parsed = await ctx.readJsonBodyOrReply(MAX_SELF_BODY_BYTES);
    if (!parsed) return true;
    if (subpath === "/companion/self/drafts") {
      return sendResult(ctx, service.createOwnerDraft(parsed.body), 201);
    }
    if (subpath === "/companion/self/capabilities/issue") {
      return sendResult(ctx, service.issueCapability(parsed.body));
    }
    return sendResult(ctx, service.act(parsed.body));
  } catch {
    if (!res.destroyed) {
      ctx.sendJson(500, false, null, {
        code: "COMPANION_SELF_ERROR",
        message: companionSelfErrorMessage("COMPANION_SELF_ERROR"),
      });
    }
    return true;
  }
}
