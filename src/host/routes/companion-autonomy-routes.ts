/**
 * Owner-only ProposalInbox routes for the P5-A-0 companion autonomy shadow slice.
 *
 *   GET  /companion/autonomy/proposals?state=&limit=&offset=
 *   POST /companion/autonomy/proposals/:id/accept   body {expectedRevision, confirm:true}
 *   POST /companion/autonomy/proposals/:id/reject   body {expectedRevision, confirm:true}
 *   POST /companion/autonomy/proposals/:id/defer    body {expectedRevision, confirm:true}
 *   GET  /companion/autonomy/contracts              (read-only list)
 *   POST /companion/autonomy/contracts              body = contract draft + confirm:true
 *   POST /companion/autonomy/contracts/:id/pause    body {expectedVersion, confirm:true}
 *
 * Every route `requireOwner()`s first: no cookie/pet/member/pairing credential can use them
 * (generic panel gates deny before this handler as well). Responses use the shared JSON
 * envelope and `sendJson` sets cache-control: no-store + x-content-type-options: nosniff.
 * There is NO execute route, NO dispatch, NO grant and NO model call anywhere in this file.
 * `accept` only records an AutonomyDecision (state change + audit) and never grants anything.
 */
import {
  COMPANION_AUTONOMY_LIMITS,
  COMPANION_AUTONOMY_PROPOSAL_STATES,
  companionAutonomyMessage,
  type CompanionAutonomyProposalState,
} from "../../domain/companion-autonomy.ts";
import type { CompanionAutonomyProposalInboxService } from "../../app/companion-autonomy-proposal-inbox.ts";
import type { CompanionAutonomyStore } from "../../storage/companion-autonomy-store.ts";
import type { RouteContext } from "../route-helpers.ts";

const BASE = "/companion/autonomy";
const PROPOSALS = `${BASE}/proposals`;
const CONTRACTS = `${BASE}/contracts`;
const MAX_BODY = 16 * 1024;

function failStatus(code: string): number {
  switch (code) {
    case "AUTONOMY_INVALID":
    case "PROPOSAL_INVALID":
      return 400;
    case "AUTONOMY_NOT_FOUND":
    case "PROPOSAL_NOT_FOUND":
      return 404;
    case "PROPOSAL_CONFLICT":
    case "PROPOSAL_NOT_PENDING":
    case "AUTONOMY_CONFLICT":
      return 409;
    case "PROPOSAL_EXPIRED":
      return 410;
    default:
      return 500;
  }
}

function sendDomain<T>(ctx: RouteContext, result: import("../../domain/types.ts").DomainResult<T>): true {
  if (result.ok) {
    ctx.sendJson(200, true, result.data, null);
    return true;
  }
  ctx.sendJson(failStatus(result.code), false, null, { code: result.code, message: companionAutonomyMessage(result.code) });
  return true;
}

function unavailable(ctx: RouteContext): true {
  ctx.sendJson(503, false, null, { code: "AUTONOMY_UNAVAILABLE", message: companionAutonomyMessage("AUTONOMY_UNAVAILABLE") });
  return true;
}

function parseListQuery(ctx: RouteContext): { limit: number; offset: number; state?: CompanionAutonomyProposalState } | null {
  let limit: number = COMPANION_AUTONOMY_LIMITS.listDefaultLimit;
  let offset = 0;
  let state: CompanionAutonomyProposalState | undefined;
  for (const key of ctx.sp.keys()) {
    if (key !== "limit" && key !== "offset" && key !== "state") return null;
    const vals = ctx.sp.getAll(key);
    if (vals.length !== 1) return null;
    const raw = vals[0] ?? "";
    if (key === "state") {
      if (!(COMPANION_AUTONOMY_PROPOSAL_STATES as readonly string[]).includes(raw)) return null;
      state = raw as CompanionAutonomyProposalState;
    } else if (!/^[0-9]{1,6}$/.test(raw)) return null;
    else {
      const n = Number(raw);
      if (!Number.isSafeInteger(n)) return null;
      if (key === "limit") {
        if (n < 1 || n > COMPANION_AUTONOMY_LIMITS.listMaxLimit) return null;
        limit = n;
      } else offset = n;
    }
  }
  return { limit, offset, ...(state !== undefined ? { state } : {}) };
}

function proposalAction(subpath: string): { id: string; action: "accept" | "reject" | "defer" } | null {
  if (!subpath.startsWith(`${PROPOSALS}/`)) return null;
  const rest = subpath.slice(PROPOSALS.length + 1).split("/");
  if (rest.length !== 2) return null;
  const [id, action] = rest;
  if (!id || (action !== "accept" && action !== "reject" && action !== "defer")) return null;
  if (!/^app_[A-Za-z0-9_-]{1,124}$/.test(id)) return null;
  return { id, action };
}

export async function tryHandleCompanionAutonomyRoutes(ctx: RouteContext): Promise<boolean> {
  const isAutonomyPath = ctx.subpath === BASE || ctx.subpath.startsWith(`${BASE}/`);
  if (!isAutonomyPath) return false;

  // Owner-only before reading any state: non-owner gets 403 OWNER_REQUIRED with zero writes.
  if (!ctx.requireOwner()) return true;

  const inbox: CompanionAutonomyProposalInboxService | undefined = ctx.deps.companionAutonomyInbox;
  const store: CompanionAutonomyStore | undefined = ctx.deps.companionAutonomyStore;

  if (ctx.method === "GET" && ctx.subpath === PROPOSALS) {
    if (!inbox) return unavailable(ctx);
    const parsed = parseListQuery(ctx);
    if (!parsed) {
      ctx.sendJson(400, false, null, { code: "INVALID_QUERY", message: "查询参数无效：仅支持 state、limit、offset。" });
      return true;
    }
    try {
      ctx.sendJson(200, true, inbox.list(parsed), null);
    } catch {
      unavailable(ctx);
    }
    return true;
  }

  const pa = ctx.method === "POST" ? proposalAction(ctx.subpath) : null;
  if (pa) {
    if (!inbox) return unavailable(ctx);
    const body = await ctx.readJsonBodyOrReply(MAX_BODY);
    if (body === null) return true;
    const keys = Object.keys(body.body);
    if (keys.length !== 2 || !keys.includes("expectedRevision") || !keys.includes("confirm")) {
      ctx.sendJson(400, false, null, { code: "PROPOSAL_INVALID", message: companionAutonomyMessage("PROPOSAL_INVALID") });
      return true;
    }
    const input = { expectedRevision: body.body.expectedRevision, confirm: body.body.confirm };
    const result = pa.action === "accept"
      ? inbox.accept(pa.id, input)
      : pa.action === "reject"
        ? inbox.reject(pa.id, input)
        : inbox.defer(pa.id, input);
    return sendDomain(ctx, result);
  }

  if (ctx.method === "GET" && ctx.subpath === CONTRACTS) {
    if (!store) return unavailable(ctx);
    ctx.sendJson(200, true, { items: store.listContracts() }, null);
    return true;
  }

  if (ctx.method === "POST" && ctx.subpath === CONTRACTS) {
    if (!store) return unavailable(ctx);
    const body = await ctx.readJsonBodyOrReply(MAX_BODY);
    if (body === null) return true;
    const raw = body.body as Record<string, unknown>;
    if (raw.confirm !== true) {
      ctx.sendJson(400, false, null, { code: "AUTONOMY_INVALID", message: "创建合同需要 confirm:true。" });
      return true;
    }
    const { confirm: _confirm, ...draft } = raw;
    const ownerId = ctx.peer?.principal?.kind === "owner" ? String(ctx.peer.principal.id ?? "owner") : "owner";
    return sendDomain(ctx, store.createContract({ ...draft, ownerId }));
  }

  if (ctx.method === "POST" && ctx.subpath.startsWith(`${CONTRACTS}/`) && ctx.subpath.endsWith("/pause")) {
    if (!store) return unavailable(ctx);
    const id = ctx.subpath.slice(CONTRACTS.length + 1, -"/pause".length);
    if (!/^auc_[A-Za-z0-9_-]{1,124}$/.test(id)) {
      ctx.sendJson(404, false, null, { code: "AUTONOMY_NOT_FOUND", message: companionAutonomyMessage("AUTONOMY_NOT_FOUND") });
      return true;
    }
    const body = await ctx.readJsonBodyOrReply(MAX_BODY);
    if (body === null) return true;
    if (body.body.confirm !== true || typeof body.body.expectedVersion !== "number") {
      ctx.sendJson(400, false, null, { code: "AUTONOMY_INVALID", message: companionAutonomyMessage("AUTONOMY_INVALID") });
      return true;
    }
    const result = store.pauseContract(id, Number(body.body.expectedVersion), "OWNER_PAUSED", undefined);
    return sendDomain(ctx, result);
  }

  // Any remaining path under the autonomy namespace is an unknown autonomy route (there is no
  // /execute or any other action verb); answer 404 ourselves so it cannot fall through.
  ctx.sendJson(404, false, null, { code: "NOT_FOUND", message: "Unknown companion autonomy route" });
  return true;
}
