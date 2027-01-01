/**
 * W2-B K4 — owner-only capability catalog & budget reservation read routes.
 *
 * Mount (integration window; this worktree does not edit panel-routes.ts):
 *   - panel-routes DOMAIN_ROUTES: append `createW24CapabilityRouteHandler(deps)`.
 *   - The handler accepts `rctx.subpath` paths under `/w24-capabilities` (panel prefix
 *     `/superfish/api` → `/superfish/api/w24-capabilities/...`).
 *
 *   GET  /w24-capabilities/catalog                      capability catalog (+ parameterSummary)
 *   GET  /w24-capabilities/catalog/:id/parameters       plain-language parameter table
 *   GET  /w24-capabilities/budget-reservations          ledger status (read-only snapshot)
 *   POST /w24-capabilities/budget-reservations/probe    reserve a seat (owner test probe)
 *   POST /w24-capabilities/budget-reservations/settle   commit/release a probe reservation
 *
 * Every route is behind `rctx.requireOwner()`: the owner identity comes only from the verified
 * host boundary, never from a request body. The pure router also refuses any `isOwner !== true`.
 */
import type { RouteContext } from "../route-helpers.ts";
import type { CapabilityDescriber } from "../../app/capabilities/capability-describer.ts";
import type { BudgetReservationLedger } from "../../app/capabilities/budget-reservation.ts";

export const W24_CAPABILITY_ROUTE_SUBPATH = "/w24-capabilities";
export const W24_CAPABILITY_ROUTE_PREFIX = "/superfish/api/v3/w24-capabilities";

export interface W24CapabilityRequest {
  readonly method: string;
  readonly path: string;
  readonly isOwner: boolean;
  readonly body?: unknown;
  /** True when `path` already came through parseSafeSubpath (decoded once) — do not decode again. */
  readonly pathDecoded?: boolean;
}

export interface W24CapabilityRouteResult {
  readonly status: number;
  readonly body: {
    readonly ok: boolean;
    readonly data: unknown;
    readonly error: { readonly code: string; readonly message: string } | null;
  };
}

export interface W24CapabilityRoutesDeps {
  readonly describer: CapabilityDescriber;
  readonly budgetReservations: BudgetReservationLedger;
  readonly now?: () => string;
}

function routeSuffix(path: string): string | null {
  const qIndex = path.indexOf("?");
  const pathname = qIndex >= 0 ? path.slice(0, qIndex) : path;
  const index = pathname.indexOf("w24-capabilities");
  if (index < 0) return null;
  const tail = pathname.slice(index + "w24-capabilities".length).replace(/\/+$/, "") || "/";
  return qIndex >= 0 ? `${tail}${path.slice(qIndex)}` : tail;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function intQuery(value: string | null, fallback: number): number | null {
  if (value === null) return fallback;
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/**
 * Pure request router (used by tests and by the RouteContext adapter below). All auth decisions
 * are made from the explicit `isOwner` boolean (host-boundary derived, never from request JSON).
 */
export function createW24CapabilityRouter(deps: W24CapabilityRoutesDeps) {
  return async (req: W24CapabilityRequest): Promise<W24CapabilityRouteResult> => {
    const reply = (status: number, data: unknown, error: W24CapabilityRouteResult["body"]["error"] = null): W24CapabilityRouteResult => ({
      status, body: { ok: error === null, data, error },
    });
    const fail = (status: number, code: string, message: string): W24CapabilityRouteResult => reply(status, null, { code, message });
    const route = routeSuffix(req.path);
    if (route === null) return fail(404, "NOT_FOUND", "没有找到对应的能力路由");
    if (req.isOwner !== true) return fail(403, "OWNER_REQUIRED", "需要宿主所有者授权后才能操作");
    const method = req.method.toUpperCase();
    const [routePath, search] = route.split("?", 2);
    const query = new URLSearchParams(search ?? "");
    try {
      if (method === "GET" && routePath === "/catalog") {
        const view = await deps.describer.listCapabilities();
        const q = (query.get("q") ?? "").trim().toLowerCase();
        const rawLimit = intQuery(query.get("limit"), 200);
        if (rawLimit === null || rawLimit < 1) return fail(400, "INVALID_QUERY", "查询参数不正确");
        const limit = Math.min(200, rawLimit);
        const matched = q
          ? view.items.filter((item) => `${item.nameZh} ${item.purposeZh} ${item.toolName}`.toLowerCase().includes(q))
          : view.items;
        return reply(200, { ...view, items: matched.slice(0, limit), matchedCount: matched.length });
      }
      const parametersMatch = /^\/catalog\/(.+)\/parameters$/.exec(routePath);
      if (method === "GET" && parametersMatch) {
        // rctx.subpath is produced by parseSafeSubpath, which already decoded the pathname
        // once (pathDecoded=true) — decoding again would corrupt a literal "%25" payload or
        // throw URIError. A direct pure-router caller may still pass an encoded path.
        const rawId = parametersMatch[1]!;
        let capabilityId = rawId;
        if (req.pathDecoded !== true) {
          try { capabilityId = decodeURIComponent(rawId); } catch { capabilityId = rawId; }
        }
        const item = await deps.describer.getCapability(capabilityId);
        if (!item) return fail(404, "CAPABILITY_NOT_FOUND", "没有找到这项能力");
        return reply(200, {
          capabilityId: item.capabilityId,
          nameZh: item.nameZh,
          purposeZh: item.purposeZh,
          riskLevel: item.riskLevel,
          parameterSummary: item.parameterSummary,
        });
      }
      if (method === "GET" && routePath === "/budget-reservations") {
        const poolId = query.get("poolId") ?? undefined;
        return reply(200, deps.budgetReservations.snapshot(poolId));
      }
      if (method === "POST" && routePath === "/budget-reservations/probe") {
        if (!isRecord(req.body)) return fail(400, "INVALID_BODY", "请求内容格式不对");
        const body = req.body;
        const poolId = typeof body.poolId === "string" ? body.poolId : "";
        const capacity = typeof body.capacity === "number" ? body.capacity : Number(body.capacity);
        const units = body.units === undefined ? 1 : Number(body.units);
        const ttlMs = body.ttlMs === undefined ? undefined : Number(body.ttlMs);
        const used = body.used === undefined ? undefined : Number(body.used);
        const claim = deps.budgetReservations.tryReserve({
          poolId, capacity, units,
          ...(ttlMs === undefined ? {} : { ttlMs }),
          ...(used === undefined ? {} : { used }),
        });
        if (!claim.ok) {
          return fail(400, claim.code ?? "BUDGET_INVALID", claim.message ?? "预算预留未生效");
        }
        return reply(200, { claim, snapshot: deps.budgetReservations.snapshot(poolId) });
      }
      if (method === "POST" && routePath === "/budget-reservations/settle") {
        if (!isRecord(req.body) || typeof req.body.reservationId !== "string") {
          return fail(400, "INVALID_BODY", "请求内容格式不对");
        }
        const result = req.body.outcome === "commit"
          ? deps.budgetReservations.commit(req.body.reservationId)
          : req.body.outcome === "release"
            ? deps.budgetReservations.release(req.body.reservationId)
            : null;
        if (result === null) return fail(400, "INVALID_BODY", "请说明是提交还是释放");
        if (result === false) return fail(404, "BUDGET_RESERVATION_NOT_FOUND", "没有找到这条预算预留，未作任何更改");
        return reply(200, { settlement: req.body.outcome, applied: result, snapshot: deps.budgetReservations.snapshot() });
      }
      return fail(404, "NOT_FOUND", "没有找到对应的能力路由");
    } catch {
      return fail(500, "CAPABILITY_GOVERNANCE_UNAVAILABLE", "暂时无法处理能力治理请求");
    }
  };
}

/**
 * RouteContext adapter for panel-routes `DOMAIN_ROUTES`. Calls `rctx.requireOwner()` FIRST on
 * every matched path (a missing owner reply is already sent by requireOwner), reads JSON only
 * for POST, then hands off to the pure router.
 */
export function createW24CapabilityRouteHandler(deps: W24CapabilityRoutesDeps): (rctx: RouteContext) => Promise<boolean> {
  const router = createW24CapabilityRouter(deps);
  return async (rctx: RouteContext): Promise<boolean> => {
    const pathText = typeof rctx.subpath === "string" ? rctx.subpath : "";
    if (!pathText.includes("w24-capabilities")) return false;
    if (!rctx.requireOwner()) return true;
    let body: unknown;
    if ((rctx.method || "").toUpperCase() === "POST") {
      const parsed = await rctx.readJsonBodyOrReply();
      if (!parsed) return true;
      body = parsed.body;
    }
    const res = await router({ method: rctx.method, path: pathText + (rctx.sp?.toString() ? `?${rctx.sp.toString()}` : ""), isOwner: true, pathDecoded: true, ...(body === undefined ? {} : { body }) });
    rctx.sendJson(res.status, res.body.ok, res.body.data, res.body.error);
    return true;
  };
}

/** Alias for PM wiring: same function named `tryHandle*` in the house style. */
export const tryHandleW24CapabilityRoutes = createW24CapabilityRouteHandler;
