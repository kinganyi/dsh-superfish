/**
 * W24 path routes — PM 挂载说明（prefix: /superfish/api/n1/w24/paths）
 * 依赖 deps.registry: SfPathRegistry（src/app/storage/sf-path-registry.ts）→ listRootHealth()/toFsPath(uri)；
 * 依赖 deps.planMigration 可注入（默认 src/app/storage/cold-migration-coordinator.ts → planMigration(input)）。
 * 挂载：panel-routes（/superfish/api 前缀）内 `if (await tryHandleW24PathRoutes(rctx, deps)) return;` 传入 `{ registry }`。
 * 路由：GET /roots|/list 根列表+健康；POST /resolve {uri} 干跑解析；POST /plan {sourceRoot,targetRoot,fileRelPaths?} 计划干跑。全 owner 守卫；无任何 HTTP 写盘迁移入口。
 */
import { existsSync } from "node:fs";
import type { RouteContext } from "../route-helpers.ts";
import { SfPathError, type SfPathRegistry } from "../../app/storage/sf-path-registry.ts";
import {
  ColdMigrationError,
  planMigration as defaultPlanMigration,
  type MigrationPlan,
  type PlanMigrationInput,
} from "../../app/storage/cold-migration-coordinator.ts";

export const W24_PATH_ROUTE_PREFIX = "/superfish/api/n1/w24/paths";

export interface W24PathRouteDeps {
  readonly registry: SfPathRegistry;
  readonly planMigration?: (input: PlanMigrationInput) => MigrationPlan;
}

function tailOf(ctx: RouteContext): string | null {
  const raw = ctx.req?.url ?? "";
  const pathname = raw.split("?")[0] ?? "";
  const idx = pathname.indexOf(W24_PATH_ROUTE_PREFIX);
  if (idx >= 0) {
    const rest = pathname.slice(idx + W24_PATH_ROUTE_PREFIX.length);
    if (rest === "" || rest === "/") return "/";
    if (rest.startsWith("/")) return rest;
  }
  const sub = typeof ctx.subpath === "string" ? ctx.subpath : "";
  if (sub === "/n1/w24/paths") return "/";
  if (sub.startsWith("/n1/w24/paths/")) return sub.slice("/n1/w24/paths".length);
  return null;
}

export async function tryHandleW24PathRoutes(ctx: RouteContext, deps: W24PathRouteDeps): Promise<boolean> {
  const tail = tailOf(ctx);
  if (tail === null) return false;
  if (!ctx.requireOwner()) return true;
  const ok = (value: unknown) => {
    if (!ctx.res.writableEnded && !ctx.res.destroyed) ctx.sendJson(200, true, value, null);
    return true;
  };
  try {
    if (ctx.method === "GET") {
      if (tail === "/" || tail === "/roots" || tail === "/list") return ok({ roots: deps.registry.listRootHealth() });
      if (tail === "/health") {
        const alias = (ctx.sp.get("alias") ?? "").trim();
        if (!alias) { ctx.sendJson(400, false, null, { code: "W24_PATH_BAD_REQUEST", message: "缺少 alias。" }); return true; }
        return ok({ alias, health: deps.registry.inspectRootHealth(alias) });
      }
      ctx.sendJson(404, false, null, { code: "W24_PATH_NOT_FOUND", message: "未知的 path 路由。" });
      return true;
    }
    if (ctx.method !== "POST") {
      ctx.sendJson(405, false, null, { code: "W24_METHOD_NOT_ALLOWED", message: "仅支持 GET/POST。" });
      return true;
    }
    const parsed = await ctx.readJsonBodyOrReply(1024 * 1024);
    if (!parsed) return true;
    const body = parsed.body as Record<string, unknown>;
    if (tail === "/resolve") {
      const uri = typeof body.uri === "string" ? body.uri.trim() : "";
      if (!uri) { ctx.sendJson(400, false, null, { code: "W24_PATH_BAD_REQUEST", message: "缺少 uri。" }); return true; }
      const absPath = deps.registry.toFsPath(uri);
      return ok({ uri, absPath, exists: existsSync(absPath) });
    }
    if (tail === "/plan") {
      if (typeof body.sourceRoot !== "string" || typeof body.targetRoot !== "string") {
        ctx.sendJson(400, false, null, { code: "W24_PATH_BAD_REQUEST", message: "需要 sourceRoot 与 targetRoot。" });
        return true;
      }
      let fileRelPaths: string[] | undefined;
      if (body.fileRelPaths !== undefined) {
        if (!Array.isArray(body.fileRelPaths) || !body.fileRelPaths.every((x) => typeof x === "string")) {
          ctx.sendJson(400, false, null, { code: "W24_PATH_BAD_REQUEST", message: "fileRelPaths 必须是字符串数组。" });
          return true;
        }
        fileRelPaths = body.fileRelPaths as string[];
      }
      const planner = deps.planMigration ?? defaultPlanMigration;
      const plan = planner({ sourceRoot: body.sourceRoot, targetRoot: body.targetRoot, ...(fileRelPaths ? { fileRelPaths } : {}) });
      return ok({ dryRun: true, ...plan });
    }
    ctx.sendJson(404, false, null, { code: "W24_PATH_NOT_FOUND", message: "未知的 path 路由（本路由不提供写盘迁移）。" });
    return true;
  } catch (error) {
    if (!ctx.res.writableEnded && !ctx.res.destroyed) {
      if (error instanceof SfPathError || error instanceof ColdMigrationError) {
        ctx.sendJson(400, false, null, { code: error.code, message: error.message });
      } else {
        ctx.sendJson(503, false, null, { code: "W24_PATH_UNAVAILABLE", message: "路径服务暂不可用。" });
      }
    }
    return true;
  }
}
