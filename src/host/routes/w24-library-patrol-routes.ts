/**
 * W24 library-patrol routes — PM 挂载说明（prefix: /superfish/api/n1/w24/library-patrol）
 * 依赖 deps.patrol: MaterialPatrolService（src/app/library/material-patrol-service.ts）
 * 方法：buildPatrolPromptPacket(projectId) → 巡检提示包；ingestPatrolCandidates(projectId, sessionUid, candidates) → 过滤提交结果。
 * 挂载：panel-routes（/superfish/api 前缀）内 `if (await tryHandleW24LibraryPatrolRoutes(rctx, deps)) return;` 传入 `{ patrol }`。
 * 路由：GET/POST /preview；POST /ingest {projectId,sessionUid,candidates}。全部先 ctx.requireOwner()。
 */
import type { RouteContext } from "../route-helpers.ts";
import type { MaterialPatrolService } from "../../app/library/material-patrol-service.ts";

export const W24_LIBRARY_PATROL_ROUTE_PREFIX = "/superfish/api/n1/w24/library-patrol";

export interface W24LibraryPatrolRouteDeps {
  readonly patrol: MaterialPatrolService;
}

function tailOf(ctx: RouteContext): string | null {
  const raw = ctx.req?.url ?? "";
  const pathname = raw.split("?")[0] ?? "";
  const idx = pathname.indexOf(W24_LIBRARY_PATROL_ROUTE_PREFIX);
  if (idx >= 0) {
    const rest = pathname.slice(idx + W24_LIBRARY_PATROL_ROUTE_PREFIX.length);
    if (rest === "" || rest === "/") return "/";
    if (rest.startsWith("/")) return rest;
  }
  const sub = typeof ctx.subpath === "string" ? ctx.subpath : "";
  if (sub === "/n1/w24/library-patrol") return "/";
  if (sub.startsWith("/n1/w24/library-patrol/")) return sub.slice("/n1/w24/library-patrol".length);
  return null;
}

export async function tryHandleW24LibraryPatrolRoutes(ctx: RouteContext, deps: W24LibraryPatrolRouteDeps): Promise<boolean> {
  const tail = tailOf(ctx);
  if (tail === null) return false;
  if (!ctx.requireOwner()) return true;
  const ok = (value: unknown) => {
    if (!ctx.res.writableEnded && !ctx.res.destroyed) ctx.sendJson(200, true, value, null);
    return true;
  };
  try {
    if (ctx.method === "GET") {
      if (tail === "/preview") {
        const projectId = (ctx.sp.get("projectId") ?? ctx.sp.get("project") ?? "").trim();
        if (!projectId) { ctx.sendJson(400, false, null, { code: "W24_PATROL_BAD_REQUEST", message: "缺少 projectId。" }); return true; }
        return ok(deps.patrol.buildPatrolPromptPacket(projectId));
      }
      ctx.sendJson(404, false, null, { code: "W24_PATROL_NOT_FOUND", message: "未知的巡检路由。" });
      return true;
    }
    if (ctx.method !== "POST") {
      ctx.sendJson(405, false, null, { code: "W24_METHOD_NOT_ALLOWED", message: "仅支持 GET/POST。" });
      return true;
    }
    const parsed = await ctx.readJsonBodyOrReply(1024 * 1024);
    if (!parsed) return true;
    const body = parsed.body as Record<string, unknown>;
    if (tail === "/preview") {
      const projectId = typeof body.projectId === "string" ? body.projectId.trim() : "";
      if (!projectId) { ctx.sendJson(400, false, null, { code: "W24_PATROL_BAD_REQUEST", message: "缺少 projectId。" }); return true; }
      return ok(deps.patrol.buildPatrolPromptPacket(projectId));
    }
    if (tail === "/ingest") {
      const projectId = typeof body.projectId === "string" ? body.projectId.trim() : "";
      const sessionUid = typeof body.sessionUid === "string" ? body.sessionUid.trim() : "";
      if (!projectId || !sessionUid || !Array.isArray(body.candidates)) {
        ctx.sendJson(400, false, null, { code: "W24_PATROL_BAD_REQUEST", message: "请提供项目编号、来源会话标识与候选资料列表。" });
        return true;
      }
      const result = await deps.patrol.ingestPatrolCandidates(projectId, sessionUid, body.candidates as unknown[]);
      return ok(result);
    }
    ctx.sendJson(404, false, null, { code: "W24_PATROL_NOT_FOUND", message: "未知的巡检路由。" });
    return true;
  } catch (error) {
    if (!ctx.res.writableEnded && !ctx.res.destroyed) {
      ctx.sendJson(503, false, null, { code: "W24_PATROL_UNAVAILABLE", message: "资料巡检服务暂不可用。" });
    }
    return true;
  }
}
