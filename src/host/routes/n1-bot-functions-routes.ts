/**
 * Stage N1 伙伴 BOT 页深化路由（IN-008 / IN-009）。
 *
 * 独立命名空间 /n1/bot-functions/*（与 n1-knowledge-bot-routes.ts 的 /n1/bots/* 零重叠），
 * 仅另挂一个 GET /n1/bots/:botId/memory-buckets（4 段，现有 /n1/bots 详情路由只认 3 段，不命中）。
 */
import { N1BotFunctionsService } from "../../app/bots/n1-bot-functions-service.ts";
import { N1BotError, N1BotOverviewService } from "../../app/bots/n1-bot-overview-service.ts";
import { readVerifiedOwnerContext, type RouteContext } from "../route-helpers.ts";

const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function partsOf(subpath: string): string[] {
  return subpath
    .split("/")
    .filter(Boolean)
    .map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    });
}

function bad(rctx: RouteContext, code: string, message: string): true {
  rctx.sendJson(400, false, null, { code, message });
  return true;
}

function fail(rctx: RouteContext, error: unknown): true {
  if (error instanceof N1BotError) {
    rctx.sendJson(error.status, false, null, { code: error.code, message: error.message });
    return true;
  }
  rctx.sendJson(500, false, null, { code: "N1_BOT_FUNCTIONS_FAILED", message: "伙伴职能服务暂时不可用，请稍后重试" });
  return true;
}

/** actorId 只取可信的已验证 owner 上下文（真实 HTTP requireOwner 才写入），没有就固定 owner；绝不采信 body.actor。 */
function verifiedOwnerActorId(rctx: RouteContext): string {
  const verified = readVerifiedOwnerContext(rctx);
  const id = verified?.principalId?.trim();
  return id && id.length > 0 ? id : "owner";
}

/** 伙伴 BOT 页的职能全生命周期 + 三类记忆分桶路由；签名与 DOMAIN_ROUTES 元素完全一致。 */
export async function handleN1BotFunctionsRoutes(rctx: RouteContext): Promise<boolean> {
  const method = rctx.method;
  const seg = rctx.seg && rctx.seg.length > 0 ? [...rctx.seg] : partsOf(rctx.subpath);
  if (seg[0] !== "n1") return false;

  const isMemoryBuckets =
    method === "GET" && seg.length === 4 && seg[1] === "bots" && seg[3] === "memory-buckets" && !!seg[2] && SAFE_ID_RE.test(seg[2]);
  const isAvailable = method === "GET" && seg.length === 2 && seg[1] === "bot-functions";
  const isBotFunctions = method === "GET" && seg.length === 4 && seg[1] === "bot-functions" && seg[2] === "bot" && !!seg[3] && SAFE_ID_RE.test(seg[3]);
  const isMount = method === "POST" && seg.length === 5 && seg[1] === "bot-functions" && seg[2] === "bot" && !!seg[3] && SAFE_ID_RE.test(seg[3]) && seg[4] === "mount";
  const isUnmount = method === "POST" && seg.length === 5 && seg[1] === "bot-functions" && seg[2] === "bot" && !!seg[3] && SAFE_ID_RE.test(seg[3]) && seg[4] === "unmount";
  const isExport = method === "GET" && seg.length === 4 && seg[1] === "bot-functions" && seg[2] !== "bot" && !!seg[2] && SAFE_ID_RE.test(seg[2]) && seg[3] === "export";
  const isImport = method === "POST" && seg.length === 3 && seg[1] === "bot-functions" && seg[2] === "import";
  const isPublish = method === "POST" && seg.length === 4 && seg[1] === "bot-functions" && seg[2] !== "bot" && !!seg[2] && SAFE_ID_RE.test(seg[2]) && seg[3] === "publish";
  if (!isMemoryBuckets && !isAvailable && !isBotFunctions && !isMount && !isUnmount && !isExport && !isImport && !isPublish) {
    return false;
  }
  if (!rctx.requireOwner()) return true;

  try {
    if (isMemoryBuckets) {
      const overview = new N1BotOverviewService(rctx.deps.engine, rctx.deps.controlDb);
      rctx.sendJson(200, true, await overview.getBotMemoryBuckets(seg[2]!), null);
      return true;
    }
    const service = new N1BotFunctionsService(rctx.deps.engine);
    if (isAvailable) {
      rctx.sendJson(200, true, await service.listAvailableFunctions(), null);
      return true;
    }
    if (isBotFunctions) {
      rctx.sendJson(200, true, await service.listBotFunctions(seg[3]!), null);
      return true;
    }
    if (isExport) {
      rctx.sendJson(200, true, await service.exportFunctionMarkdown(seg[2]!), null);
      return true;
    }
    if (isMount || isUnmount || isImport || isPublish) {
      const parsed = await rctx.readJsonBodyOrReply();
      if (!parsed) return true;
      const b = parsed.body;
      const actor = verifiedOwnerActorId(rctx);
      if (isMount || isUnmount) {
        const functionId = typeof b.functionId === "string" ? b.functionId.trim() : "";
        if (!functionId) return bad(rctx, "INVALID_FUNCTION_ID", "请选择要挂载的职能");
        const attribution = rctx.panelAttribution(rctx.isOwner, actor);
        const data = isMount
          ? await service.mountFunction(seg[3]!, functionId, actor, attribution, typeof b.note === "string" ? b.note : "")
          : await service.unmountFunction(seg[3]!, functionId, actor, attribution);
        rctx.sendJson(200, true, data, null);
        return true;
      }
      if (isImport) {
        const text = typeof b.text === "string" ? b.text : typeof b.content === "string" ? b.content : "";
        if (!text.trim()) return bad(rctx, "INVALID_FUNCTION_PACKAGE", "请粘贴 SKILL.md 或 sffunction@1 JSON 内容");
        const draft = await service.importFunctionDraft(text, actor, rctx.panelAttribution(rctx.isOwner, actor));
        rctx.sendJson(200, true, draft, null);
        return true;
      }
      const revision = b.revision;
      if ((typeof revision !== "number" && typeof revision !== "string") ||
          (typeof revision === "string" && !revision.trim()) ||
          (typeof revision === "number" && !Number.isFinite(revision))) {
        return bad(rctx, "INVALID_REVISION", "请提供要发布的修订号");
      }
      const approvalId = typeof b.approvalId === "string" && b.approvalId.trim() ? b.approvalId.trim() : null;
      const attribution = rctx.panelAttribution(
        rctx.isOwner,
        actor,
        approvalId ? `approval:${approvalId}` : "human_gate:function.publish",
      );
      const data = await service.publishFunctionHumanConfirmed(
        { functionId: seg[2]!, revision, confirmed: b.confirmed === true, approvalId },
        actor,
        attribution,
      );
      rctx.sendJson(200, true, data, null);
      return true;
    }
    return false;
  } catch (error) {
    return fail(rctx, error);
  }
}
