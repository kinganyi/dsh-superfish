/**
 * Phase II P2: read-only owner-panel change ledger (`GET /companion/changes`).
 *
 * The route only invokes the host's `CompanionChangeLedgerService.list()` derived read model,
 * which projects the existing pending proposals, active in-memory session alerts and
 * non-terminal attention items. It never writes, acknowledges, resolves, approves or touches
 * storage and never adds a timer or model call. All payloads are whitelist DTOs produced by the
 * service; the route only validates paging and wraps the page in the unified JSON envelope.
 *
 * Authentication reuses the owner-panel gate (`requireOwner`): a verified owner peer only (or
 * the explicit offline local-owner mode). Pairing Bearer tokens, pet/member peers, cookies and
 * unauthenticated callers are rejected before the service or any provider is read.
 *
 * Query parameters are strictly `limit` and `offset`: plain ASCII digits, single occurrence each.
 * No `since`/`cursor` parameter is accepted — `cursor` is a deterministic snapshot token of the
 * complete snapshot, never a resume or delta cursor. Unknown parameters are rejected with 400.
 *
 * A host without a wired service (old/unit-test deps) answers an empty snapshot page; a service
 * failure answers a fixed 503 without leaking any exception text.
 */
import {
  CompanionChangeLedgerService,
  COMPANION_CHANGE_LEDGER_MAX_LIMIT,
  COMPANION_CHANGE_LEDGER_MIN_LIMIT,
  type CompanionChangeLedgerQuery,
} from "../../app/companion-change-ledger-service.ts";
import type { RouteContext } from "../route-helpers.ts";

const CHANGES_SUBPATH = "/companion/changes";
const INVALID_QUERY_MESSAGE =
  `查询参数无效：仅支持 limit（${COMPANION_CHANGE_LEDGER_MIN_LIMIT}–${COMPANION_CHANGE_LEDGER_MAX_LIMIT} 的整数）与 offset（非负整数）。`;
const UNAVAILABLE_MESSAGE = "变更账本暂时无法读取，请稍后再试。";

export const COMPANION_CHANGES_QUERY_KEYS: readonly string[] = Object.freeze(["limit", "offset"]);

type ParsedPaging =
  | { readonly ok: true; readonly limit?: number; readonly offset?: number }
  | { readonly ok: false };

/**
 * Strict query parsing. Only `limit` and `offset`, at most once each, plain ASCII digits only.
 * Numeric `limit` is passed through and clamped by the service (1..100); `limit=0` clamps to 1
 * and `limit=999` clamps to 100. `offset` must fit a non-negative safe integer.
 */
function parsePagingQuery(sp: URLSearchParams): ParsedPaging {
  for (const key of sp.keys()) {
    if (key !== "limit" && key !== "offset") return { ok: false };
  }
  const limits = sp.getAll("limit");
  const offsets = sp.getAll("offset");
  if (limits.length > 1 || offsets.length > 1) return { ok: false };
  const out: { limit?: number; offset?: number } = {};
  if (limits.length === 1) {
    const raw = limits[0]!;
    if (!/^[0-9]{1,3}$/.test(raw)) return { ok: false };
    out.limit = Number(raw);
  }
  if (offsets.length === 1) {
    const raw = offsets[0]!;
    if (!/^[0-9]{1,16}$/.test(raw)) return { ok: false };
    const value = Number(raw);
    if (!Number.isSafeInteger(value)) return { ok: false };
    out.offset = value;
  }
  return { ok: true, ...out };
}

export async function tryHandleCompanionChangesRoutes(ctx: RouteContext): Promise<boolean> {
  if (ctx.subpath !== CHANGES_SUBPATH) return false;
  if (ctx.method !== "GET") return false;
  if (!ctx.requireOwner()) return true;

  const parsed = parsePagingQuery(ctx.sp);
  if (!parsed.ok) {
    ctx.sendJson(400, false, null, { code: "INVALID_QUERY", message: INVALID_QUERY_MESSAGE });
    return true;
  }

  const query: CompanionChangeLedgerQuery = {
    ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
    ...(parsed.offset !== undefined ? { offset: parsed.offset } : {}),
  };
  const service = ctx.deps.companionChangeLedger;
  try {
    // An unwired service (older PanelRouteDeps / tests) is simply an empty derived read model;
    // the service constructor itself does no reads and touches no storage.
    const page = service !== undefined && typeof service.list === "function"
      ? service.list(query)
      : new CompanionChangeLedgerService().list(query);
    ctx.sendJson(200, true, page, null);
  } catch {
    ctx.sendJson(503, false, null, { code: "CHANGES_UNAVAILABLE", message: UNAVAILABLE_MESSAGE });
  }
  return true;
}
