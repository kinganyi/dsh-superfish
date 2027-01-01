/**
 * W3 伙伴 BOT 页深化路由（新命名空间 /w3/partner/*）。
 *
 * 由 panel-routes.ts 的 DOMAIN_ROUTES 在 `handleN1BotFunctionsRoutes` 之后追加调用即可；
 * **非本前缀一律返回 false**，不吞相邻路由。所有分支先 `rctx.requireOwner()`（owner 门禁），
 * 依赖 `PanelRouteDeps.memoryDb`（memory.sqlite，迁移 0011 的桶归属表）/ `controlDb` / `engine`。
 */
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";
import type { RouteContext } from "../route-helpers.ts";
import { readVerifiedOwnerContext } from "../route-helpers.ts";
import {
  W3PartnerError,
  W3ProjectPersonalMemoryService,
} from "../../app/bots/w3-project-personal-memory-service.ts";
import { W3InjectionReceiptService } from "../../app/bots/w3-injection-receipt-service.ts";
import { W3PartnerCreateService } from "../../app/bots/w3-partner-create-service.ts";

const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

function partsOf(subpath: string): string[] {
  return subpath
    .split("/")
    .filter(Boolean)
    .map((part) => {
      try { return decodeURIComponent(part); } catch { return part; }
    });
}

function bad(rctx: RouteContext, code: string, message: string, status = 400): true {
  rctx.sendJson(status, false, null, { code, message });
  return true;
}

function fail(rctx: RouteContext, error: unknown): true {
  if (error instanceof W3PartnerError) {
    rctx.sendJson(error.status || 400, false, null, { code: error.code, message: error.message });
    return true;
  }
  rctx.sendJson(500, false, null, { code: "W3_PARTNER_FAILED", message: "伙伴页服务暂时不可用，请稍后重试" });
  return true;
}

function verifiedOwnerActorId(rctx: RouteContext): string {
  const verified = readVerifiedOwnerContext(rctx);
  const id = verified?.principalId?.trim();
  return id && id.length > 0 ? id : "owner";
}

function memoryDbOf(rctx: RouteContext): SqlDatabase {
  const db = rctx.deps.memoryDb;
  if (!db) throw new W3PartnerError("W3_PARTNER_MEMORY_DB_UNAVAILABLE", "记忆库连接不可用，请稍后重试", 503);
  return db;
}

function stringsOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter((item) => item.length > 0);
  if (typeof value === "string") return value.split(/[，,]/).map((item) => item.trim()).filter((item) => item.length > 0);
  return [];
}

/**
 * 伙伴 BOT 页深化 W3 路由入口。签名与 DOMAIN_ROUTES 的 DomainRouteHandler 完全一致：
 *   (rctx: RouteContext) => Promise<boolean>  —— 不是 /w3/partner 就返回 false。
 */
export async function handleW3PartnerRoutes(rctx: RouteContext): Promise<boolean> {
  const seg = rctx.seg && rctx.seg.length > 0 ? [...rctx.seg] : partsOf(rctx.subpath);
  if (seg[0] !== "w3" || seg[1] !== "partner") return false;

  const idAt = (index: number) => !!seg[index] && SAFE_ID_RE.test(seg[index]!);
  const isMemoryBuckets = rctx.method === "GET" && seg.length === 5 && seg[2] === "bots" && idAt(3) && seg[4] === "memory-buckets";
  const isInjectionReceipt = rctx.method === "GET" && seg.length === 5 && seg[2] === "bots" && idAt(3) && seg[4] === "injection-receipt";
  const isPersonalAdd = rctx.method === "POST" && seg.length === 7 && seg[2] === "bots" && idAt(3)
    && seg[4] === "projects" && idAt(5) && seg[6] === "personal-memory";
  const isPersonalRemove = rctx.method === "POST" && seg.length === 9 && seg[2] === "bots" && idAt(3)
    && seg[4] === "projects" && idAt(5) && seg[6] === "personal-memory" && idAt(7) && seg[8] === "remove";
  const longTerm = seg[2]==="bots" && idAt(3) && seg[4]==="long-term" &&
    ((seg.length===6 && idAt(5) && (rctx.method==="GET" || rctx.method==="POST")) ||
      (seg.length===5 && rctx.method==="POST"));
  const isLongTermCurrent = rctx.method === "GET" && seg.length === 7 && seg[2] === "bots" && idAt(3)
    && seg[4] === "long-term" && idAt(5) && seg[6] === "current";
  const isAiVisible = rctx.method === "POST" && seg.length === 7 && seg[2] === "bots" && idAt(3)
    && seg[4] === "memories" && idAt(5) && seg[6] === "ai-visible";
  const isQuickCreate = rctx.method === "POST" && seg.length === 4 && seg[2] === "bots" && seg[3] === "quick-create";
  const isProvenance = rctx.method === "GET" && seg.length === 5 && seg[2] === "memories" && idAt(3) && seg[4] === "provenance";
  const isMemoryCounts = rctx.method === "GET" && seg.length === 3 && seg[2] === "memory-counts";
  if (!longTerm && !isLongTermCurrent && !isMemoryBuckets && !isInjectionReceipt && !isPersonalAdd && !isPersonalRemove && !isAiVisible
    && !isQuickCreate && !isProvenance && !isMemoryCounts) {
    return false;
  }
  if (!rctx.requireOwner()) return true;

  try {
    if(longTerm){
      const service = new W3ProjectPersonalMemoryService(rctx.engine,memoryDbOf(rctx),rctx.deps.controlDb);
      if(rctx.method==="GET") rctx.sendJson(200,true,service.readLongTerm(seg[3]!,seg[5]!),null);
      else {
        const parsed=await rctx.readJsonBodyOrReply();
        if(!parsed)return true;
        const {title,body,updatedAt}=parsed.body;
        const actor=verifiedOwnerActorId(rctx);
        rctx.sendJson(200,true,service.saveLongTerm(seg[3]!,{
          memoryId:seg[5],updatedAt:typeof updatedAt==="string"?updatedAt:undefined,
          title:typeof title==="string"?title:"",body:typeof body==="string"?body:""
        },actor,rctx.panelAttribution(rctx.isOwner,actor)),null);
      }
      return true;
    }
    if (isLongTermCurrent) {
      const service = new W3ProjectPersonalMemoryService(rctx.engine, memoryDbOf(rctx), rctx.deps.controlDb);
      rctx.sendJson(200, true, service.resolveCurrentLongTerm(seg[3]!, seg[5]!), null);
      return true;
    }
    if (isMemoryBuckets) {
      const svc = new W3ProjectPersonalMemoryService(rctx.engine, memoryDbOf(rctx), rctx.deps.controlDb);
      rctx.sendJson(200, true, svc.listBuckets(seg[3]!), null);
      return true;
    }
    if (isMemoryCounts) {
      const svc = new W3ProjectPersonalMemoryService(rctx.engine, memoryDbOf(rctx), rctx.deps.controlDb);
      rctx.sendJson(200, true, svc.listMemoryCounts(), null);
      return true;
    }
    if (isProvenance) {
      const svc = new W3ProjectPersonalMemoryService(rctx.engine, memoryDbOf(rctx), rctx.deps.controlDb);
      rctx.sendJson(200, true, svc.getMemoryProvenance(seg[3]!), null);
      return true;
    }
    if (isInjectionReceipt) {
      const svc = new W3InjectionReceiptService(rctx.engine, memoryDbOf(rctx), rctx.deps.controlDb);
      const sessionUid = rctx.sp.get("sessionUid") ?? "";
      const cursor = rctx.sp.get("cursor") ?? "";
      const limit = Number(rctx.sp.get("limit") ?? 20);
      rctx.sendJson(200, true, await svc.getReceipt(seg[3]!, {
        sessionUid: sessionUid.trim() || null,
        cursor: cursor.trim() || null,
        limit: Number.isFinite(limit) ? limit : 20,
      }), null);
      return true;
    }
    if (isQuickCreate) {
      const parsed = await rctx.readJsonBodyOrReply();
      if (!parsed) return true;
      const b = parsed.body;
      const actor = verifiedOwnerActorId(rctx);
      const svc = new W3PartnerCreateService(rctx.engine);
      const created = svc.createPartner({
        name: typeof b.name === "string" ? b.name : "",
        responsibility: typeof b.responsibility === "string" ? b.responsibility : "",
        ...(typeof b.avatarUrl === "string" ? { avatarUrl: b.avatarUrl } : {}),
      }, actor, rctx.panelAttribution(rctx.isOwner, actor));
      rctx.sendJson(200, true, created, null);
      return true;
    }
    if (isPersonalAdd) {
      const parsed = await rctx.readJsonBodyOrReply();
      if (!parsed) return true;
      const b = parsed.body;
      const actor = verifiedOwnerActorId(rctx);
      const svc = new W3ProjectPersonalMemoryService(rctx.engine, memoryDbOf(rctx), rctx.deps.controlDb);
      const item = svc.addPersonalMemory({
        botId: seg[3]!,
        projectId: seg[5]!,
        title: typeof b.title === "string" ? b.title : "",
        body: typeof b.body === "string" ? b.body : "",
        tags: stringsOf(b.tags),
        ...(typeof b.kind === "string" ? { kind: b.kind } : {}),
      }, actor, rctx.panelAttribution(rctx.isOwner, actor));
      rctx.sendJson(200, true, item, null);
      return true;
    }
    if (isPersonalRemove) {
      const svc = new W3ProjectPersonalMemoryService(rctx.engine, memoryDbOf(rctx), rctx.deps.controlDb);
      rctx.sendJson(200, true, svc.removePersonalMemory({ botId: seg[3]!, projectId: seg[5]!, memoryId: seg[7]! }), null);
      return true;
    }
    if (isAiVisible) {
      const parsed = await rctx.readJsonBodyOrReply();
      if (!parsed) return true;
      if (typeof parsed.body.aiVisible !== "boolean") return bad(rctx, "INVALID_AI_VISIBLE", "请提供 aiVisible 开关");
      const actor = verifiedOwnerActorId(rctx);
      const svc = new W3ProjectPersonalMemoryService(rctx.engine, memoryDbOf(rctx), rctx.deps.controlDb);
      rctx.sendJson(200, true, svc.setMemoryAiVisible(
        { botId: seg[3]!, memoryId: seg[5]!, aiVisible: parsed.body.aiVisible },
        actor,
        rctx.panelAttribution(rctx.isOwner, actor),
      ), null);
      return true;
    }
    return false;
  } catch (error) {
    return fail(rctx, error);
  }
}
