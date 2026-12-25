import { N1KnowledgeError, N1KnowledgeService } from "../../app/knowledge/n1-knowledge-service.ts";
import { N1BotError, N1BotOverviewService } from "../../app/bots/n1-bot-overview-service.ts";
import type { RouteContext } from "../route-helpers.ts";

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

function badInput(rctx: RouteContext, code: string, message: string): true {
  rctx.sendJson(400, false, null, { code, message });
  return true;
}

function respondFailure(rctx: RouteContext, error: unknown): true {
  if (error instanceof N1KnowledgeError || error instanceof N1BotError) {
    rctx.sendJson(error.status, false, null, { code: error.code, message: error.message });
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  rctx.sendJson(500, false, null, { code: "N1_KB_BOT_FAILED", message: "知识与伙伴服务暂时不可用，请稍后重试" });
  return true;
}

function ownerAttribution(rctx: RouteContext, body: Record<string, unknown> = {}) {
  const actor = rctx.actorFromBody(body, rctx.isOwner);
  const attr = rctx.panelAttribution(rctx.isOwner, actor);
  return { actor, attr };
}

/** Stage N1 knowledge-memory and partner-BOT routes. */
export async function handleN1KnowledgeBotRoutes(rctx: RouteContext): Promise<boolean> {
  const { method, subpath } = rctx;
  const seg = partsOf(subpath);

  // `/n1/bots/options` belongs to the project spine route and must pass through untouched.
  if (method === "GET" && subpath === "/n1/bots/options") return false;

  try {
    const knowledge = new N1KnowledgeService(rctx.deps.engine, rctx.deps.controlDb);
    const bots = new N1BotOverviewService(rctx.deps.engine, rctx.deps.controlDb);

    if (method === "GET" && subpath === "/n1/knowledge/graph") {
      rctx.sendJson(200, true, await knowledge.getKnowledgeGraph(), null);
      return true;
    }
    if (method === "GET" && seg.length === 3 && seg[0] === "n1" && seg[1] === "knowledge" && seg[2] === "items") {
      rctx.sendJson(200, true, await knowledge.listReaderItems({
        side: rctx.sp.get("side") === "knowledge" || rctx.sp.get("side") === "memory" ? rctx.sp.get("side") as "knowledge" | "memory" : undefined,
        query: rctx.sp.get("query") ?? undefined,
        directory: rctx.sp.get("directory") ?? undefined,
      }), null);
      return true;
    }
    if (method === "GET" && seg.length === 4 && seg[0] === "n1" && seg[1] === "knowledge" && seg[2] === "items") {
      rctx.sendJson(200, true, await knowledge.getReaderItem(seg[3]!), null);
      return true;
    }
    if (method === "GET" && seg.length === 5 && seg[0] === "n1" && seg[1] === "knowledge" && seg[2] === "items" && seg[4] === "provenance") {
      rctx.sendJson(200, true, await knowledge.getItemProvenance(seg[3]!), null);
      return true;
    }
    if (method === "POST" && subpath === "/n1/knowledge/excerpt") {
      if (!rctx.requireOwner()) return true;
      const parsed = await rctx.readJsonBodyOrReply();
      if (!parsed) return true;
      const sourceId = typeof parsed.body.sourceId === "string" ? parsed.body.sourceId : "";
      const text = typeof parsed.body.text === "string" ? parsed.body.text : "";
      const title = typeof parsed.body.title === "string" ? parsed.body.title : undefined;
      if (!sourceId || !text.trim()) return badInput(rctx, "INVALID_EXCERPT", "sourceId 与 text 均为必填");
      rctx.sendJson(200, true, await knowledge.excerptToMemory({ sourceId, text, title }), null);
      return true;
    }
    if (method === "POST" && subpath === "/n1/knowledge/review") {
      if (!rctx.requireOwner()) return true;
      const parsed = await rctx.readJsonBodyOrReply();
      if (!parsed) return true;
      const memoryId = typeof parsed.body.memoryId === "string" ? parsed.body.memoryId : "";
      const action = parsed.body.action === "approve" || parsed.body.action === "reject" ? parsed.body.action : null;
      if (!memoryId || !action) return badInput(rctx, "INVALID_REVIEW_INPUT", "memoryId 与 action（approve/reject）均为必填");
      const { actor, attr } = ownerAttribution(rctx, parsed.body);
      await knowledge.reviewMemoryItem({ memoryId, action }, actor, attr);
      rctx.sendJson(200, true, { reviewed: true }, null);
      return true;
    }
    if (method === "PUT" && seg.length === 4 && seg[0] === "n1" && seg[1] === "knowledge" && seg[2] === "items") {
      if (!rctx.requireOwner()) return true;
      const parsed = await rctx.readJsonBodyOrReply();
      if (!parsed) return true;
      if (typeof parsed.body.bodyMarkdown !== "string") return badInput(rctx, "INVALID_DOCUMENT_BODY", "bodyMarkdown 必须是字符串");
      const { actor, attr } = ownerAttribution(rctx, parsed.body);
      rctx.sendJson(200, true, await knowledge.updateReaderDocument(seg[3]!, parsed.body.bodyMarkdown, actor, attr), null);
      return true;
    }
    if (method === "POST" && seg.length === 5 && seg[0] === "n1" && seg[1] === "knowledge" && seg[2] === "items" && seg[4] === "trash") {
      if (!rctx.requireOwner()) return true;
      const parsed = await rctx.readJsonBodyOrReply();
      if (!parsed) return true;
      const { actor, attr } = ownerAttribution(rctx, parsed.body);
      await knowledge.trashReaderItem(seg[3]!, actor, attr);
      rctx.sendJson(200, true, { trashed: true }, null);
      return true;
    }

    if (method === "GET" && subpath === "/n1/bots") {
      rctx.sendJson(200, true, await bots.listBotSummaries(), null);
      return true;
    }
    if (method === "GET" && seg.length === 3 && seg[0] === "n1" && seg[1] === "bots" && seg[2] !== "options") {
      rctx.sendJson(200, true, await bots.getBotDetail(seg[2]!), null);
      return true;
    }
    if (method === "PATCH" && seg.length === 3 && seg[0] === "n1" && seg[1] === "bots" && seg[2] !== "options") {
      if (!rctx.requireOwner()) return true;
      const parsed = await rctx.readJsonBodyOrReply();
      if (!parsed) return true;
      const input: { name?: string; bio?: string } = {};
      if (parsed.body.name !== undefined) {
        if (typeof parsed.body.name !== "string") return badInput(rctx, "INVALID_BOT_NAME", "name 必须是字符串");
        input.name = parsed.body.name;
      }
      if (parsed.body.bio !== undefined) {
        if (typeof parsed.body.bio !== "string") return badInput(rctx, "INVALID_BOT_BIO", "bio 必须是字符串");
        input.bio = parsed.body.bio;
      }
      if (input.name === undefined && input.bio === undefined) return badInput(rctx, "EMPTY_BOT_UPDATE", "至少提供 name 或 bio 一项");
      const { actor, attr } = ownerAttribution(rctx, parsed.body);
      rctx.sendJson(200, true, await bots.updateBotProfile(seg[2]!, input, actor, attr), null);
      return true;
    }
    if (method === "POST" && seg.length === 6 && seg[0] === "n1" && seg[1] === "bots" && seg[3] === "memories" && seg[5] === "forget") {
      if (!rctx.requireOwner()) return true;
      const parsed = await rctx.readJsonBodyOrReply();
      if (!parsed) return true;
      const { actor, attr } = ownerAttribution(rctx, parsed.body);
      await bots.forgetBotMemory(seg[2]!, seg[4]!, actor, attr);
      rctx.sendJson(200, true, { forgotten: true }, null);
      return true;
    }
    return false;
  } catch (error) {
    return respondFailure(rctx, error);
  }
}
