/**
 * W24 truth routes — PM 挂载说明（prefix: /superfish/api/n1/w24/truth）
 * 依赖 deps.truth: TruthProjectionService（src/app/truth/truth-projection-service.ts）；
 * 方法：searchTruth(query,{limit,includeSuperseded}) / getTruthDetail(id,{includeSuperseded}) / reconcile({memories,docs},{dryRun}) / markForgotten(keyOrId)。
 * 挂载：panel-routes（/superfish/api 前缀）内 `if (await tryHandleW24TruthRoutes(rctx, deps)) return;` 传入 `{ truth: deps.truth }`。
 * 路由：GET /search?q=&limit=；GET /detail?id=；POST /reconcile {memories,docs,dryRun}；POST /forget {id|canonicalKey}。全部先 ctx.requireOwner()。
 */
import type { RouteContext } from "../route-helpers.ts";
import { TruthProjectionError, type TruthProjectionService } from "../../app/truth/truth-projection-service.ts";

export const W24_TRUTH_ROUTE_PREFIX = "/superfish/api/n1/w24/truth";

export interface W24TruthRouteDeps {
  readonly truth: TruthProjectionService;
}

function tailOf(ctx: RouteContext): string | null {
  const raw = ctx.req?.url ?? "";
  const pathname = raw.split("?")[0] ?? "";
  const idx = pathname.indexOf(W24_TRUTH_ROUTE_PREFIX);
  if (idx >= 0) {
    const rest = pathname.slice(idx + W24_TRUTH_ROUTE_PREFIX.length);
    if (rest === "" || rest === "/") return "/";
    if (rest.startsWith("/")) return rest;
  }
  const sub = typeof ctx.subpath === "string" ? ctx.subpath : "";
  if (sub === "/n1/w24/truth") return "/";
  if (sub.startsWith("/n1/w24/truth/")) return sub.slice("/n1/w24/truth".length);
  return null;
}

function parseLimit(raw: string | null): number {
  const n = raw === null || raw === "" ? 20 : Number(raw);
  if (!Number.isFinite(n)) return 20;
  return Math.max(1, Math.min(100, Math.trunc(n)));
}

export async function tryHandleW24TruthRoutes(ctx: RouteContext, deps: W24TruthRouteDeps): Promise<boolean> {
  const tail = tailOf(ctx);
  if (tail === null) return false;
  if (!ctx.requireOwner()) return true;
  const service = deps?.truth;
  const ok = (value: unknown) => {
    if (!ctx.res.writableEnded && !ctx.res.destroyed) ctx.sendJson(200, true, value, null);
    return true;
  };
  try {
    if (!service) throw new Error("W24 truth service not available");
    if (ctx.method === "GET") {
      if (tail === "/search") {
        const q = (ctx.sp.get("q") ?? ctx.sp.get("query") ?? "").trim();
        const includeSuperseded = ctx.sp.get("includeSuperseded") === "1" || ctx.sp.get("includeSuperseded") === "true";
        const hits = service.searchTruth(q, { limit: parseLimit(ctx.sp.get("limit")), includeSuperseded });
        return ok({ query: q, count: hits.length, hits });
      }
      if (tail === "/detail") {
        const id = (ctx.sp.get("id") ?? ctx.sp.get("canonicalKey") ?? "").trim();
        if (!id) { ctx.sendJson(400, false, null, { code: "W24_TRUTH_BAD_REQUEST", message: "缺少 id。" }); return true; }
        const detail = service.getTruthDetail(id);
        if (!detail) { ctx.sendJson(404, false, null, { code: "W24_TRUTH_NOT_FOUND", message: "未找到该真相对象。" }); return true; }
        return ok(detail);
      }
      ctx.sendJson(404, false, null, { code: "W24_TRUTH_NOT_FOUND", message: "未知的 truth 路由。" });
      return true;
    }
    if (ctx.method !== "POST") {
      ctx.sendJson(405, false, null, { code: "W24_METHOD_NOT_ALLOWED", message: "仅支持 GET/POST。" });
      return true;
    }
    const parsed = await ctx.readJsonBodyOrReply(1024 * 1024);
    if (!parsed) return true;
    const body = parsed.body as Record<string, unknown>;
    if (tail === "/reconcile") {
      if (body.dryRun !== undefined && typeof body.dryRun !== "boolean") {
        ctx.sendJson(400, false, null, { code: "W24_TRUTH_BAD_REQUEST", message: "dryRun 必须是布尔值。" });
        return true;
      }
      if (body.memories !== undefined && !Array.isArray(body.memories)) {
        ctx.sendJson(400, false, null, { code: "W24_TRUTH_BAD_REQUEST", message: "memories 必须是数组。" });
        return true;
      }
      if (body.docs !== undefined && !Array.isArray(body.docs)) {
        ctx.sendJson(400, false, null, { code: "W24_TRUTH_BAD_REQUEST", message: "docs 必须是数组。" });
        return true;
      }
      const dryRun = body.dryRun === undefined ? true : body.dryRun;
      const result = service.reconcile(
        { ...(body.memories !== undefined ? { memories: body.memories as unknown[] } : {}), ...(body.docs !== undefined ? { docs: body.docs as unknown[] } : {}) },
        { dryRun },
      );
      return ok(result);
    }
    if (tail === "/forget") {
      const key = [body.id, body.canonicalKey, body.canonicalKeyOrId].find((x): x is string => typeof x === "string" && x.length > 0);
      if (!key) { ctx.sendJson(400, false, null, { code: "W24_TRUTH_BAD_REQUEST", message: "缺少 id 或 canonicalKey。" }); return true; }
      const change = service.markForgotten(key);
      if (change.changed === false && change.id === null) {
        ctx.sendJson(404, false, null, { code: "W24_TRUTH_NOT_FOUND", message: "未找到该真相对象。" });
        return true;
      }
      return ok(change);
    }
    ctx.sendJson(404, false, null, { code: "W24_TRUTH_NOT_FOUND", message: "未知的 truth 路由。" });
    return true;
  } catch (error) {
    if (!ctx.res.writableEnded && !ctx.res.destroyed) {
      if (error instanceof TruthProjectionError) ctx.sendJson(400, false, null, { code: error.code, message: error.message });
      else ctx.sendJson(503, false, null, { code: "W24_TRUTH_UNAVAILABLE", message: "统一真相服务暂不可用。" });
    }
    return true;
  }
}
