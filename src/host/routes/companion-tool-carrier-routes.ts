/**
 * Owner-authenticated provisioning entry for the P3 read-only tool carrier.
 *
 * Mounted under the existing panel prefix (default `/superfish/api`):
 *   GET  /companion/tool-carrier/provision
 *        -> read-only preview: current carrier state, the fixed read-only preset
 *           ({system.health -> system:read, project.summary -> project:read}), whether
 *           provisioning is currently allowed, and the configured gray-gate state.
 *   POST /companion/tool-carrier/provision
 *        body STRICT `{ confirm: true }`
 *        -> owner-confirmed one-time provisioning through the existing trusted
 *           `CarrierAdminService.provision()` + preset `grant()`. Missing/false confirm
 *           or any unknown field returns 400 before any service call or DB write.
 *
 * Both routes call `ctx.requireOwner()` first: the owner identity comes only from the
 * authenticated host peer (or the explicit local-owner test seam); the body never chooses
 * an actor/owner. Nothing here is reachable by a model, non-owner principal or anonymous peer.
 */
import {
  parseToolCarrierProvisionConfirm,
  toolCarrierProvisionErrorStatus,
  toolCarrierProvisionMessage,
  type ToolCarrierProvisionService,
} from "../tool-carrier-provision.ts";
import type { DomainResult } from "../../domain/types.ts";
import type { RouteContext } from "../route-helpers.ts";

export const COMPANION_TOOL_CARRIER_PROVISION_PATH = "/companion/tool-carrier/provision";
const MAX_PROVISION_BODY_BYTES = 1024;

function sendResult<T>(ctx: RouteContext, result: DomainResult<T>): true {
  if (result.ok) {
    ctx.sendJson(200, true, result.data, null);
    return true;
  }
  ctx.sendJson(
    toolCarrierProvisionErrorStatus(result.code),
    false,
    null,
    { code: result.code, message: toolCarrierProvisionMessage(result.code) },
  );
  return true;
}

function sendUnavailable(ctx: RouteContext): true {
  ctx.sendJson(503, false, null, {
    code: "TOOL_CARRIER_PROVISION_UNAVAILABLE",
    message: toolCarrierProvisionMessage("TOOL_CARRIER_PROVISION_UNAVAILABLE"),
  });
  return true;
}

export async function tryHandleCompanionToolCarrierRoutes(ctx: RouteContext): Promise<boolean> {
  if (ctx.subpath !== COMPANION_TOOL_CARRIER_PROVISION_PATH) return false;
  if (ctx.method !== "GET" && ctx.method !== "POST") return false;
  if (!ctx.requireOwner()) return true;

  const service: ToolCarrierProvisionService | undefined = ctx.deps.toolCarrierProvisionService;
  if (!service) return sendUnavailable(ctx);

  if (ctx.method === "GET") {
    return sendResult(ctx, service.preview());
  }

  const parsed = await ctx.readJsonBodyOrReply(MAX_PROVISION_BODY_BYTES);
  if (!parsed) return true;
  const confirm = parseToolCarrierProvisionConfirm(parsed.body);
  if (!confirm.ok) {
    ctx.sendJson(400, false, null, {
      code: confirm.code,
      message: toolCarrierProvisionMessage(confirm.code),
    });
    return true;
  }
  const actorId = typeof ctx.peer?.principal?.id === "string" && ctx.peer.principal.id.trim().length > 0
    ? ctx.peer.principal.id.trim()
    : "owner";
  return sendResult(ctx, service.confirm(parsed.body, actorId));
}
