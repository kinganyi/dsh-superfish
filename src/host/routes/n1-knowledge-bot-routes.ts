import { N1KnowledgeError, N1KnowledgeService } from "../../app/knowledge/n1-knowledge-service.ts";
import { N1BotError, N1BotOverviewService } from "../../app/bots/n1-bot-overview-service.ts";
import type { RouteContext } from "../route-helpers.ts";
import type { N1CorpusQuery, N1DocumentBase, N1KnowledgeFilter, N1KnowledgeMemoryInput } from '../../shared/stage-n1-contracts.ts';
import { clampGraphMaxPerSide, normalizeGraphDepth } from '../../shared/knowledge-graph-v3-contract.ts';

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
  rctx.sendJson(500, false, null, { code: "N1_KB_BOT_FAILED", message: "知识与伙伴服务暂时不可用，请稍后重试" });
  return true;
}

function ownerAttribution(rctx: RouteContext, body: Record<string, unknown> = {}) {
  const actor = rctx.actorFromBody(body, rctx.isOwner);
  const attr = rctx.panelAttribution(rctx.isOwner, actor);
  return { actor, attr };
}

function filters(sp: URLSearchParams): N1KnowledgeFilter {
  return { query: sp.get('query') ?? undefined, category: (sp.get('category') ?? undefined) as N1KnowledgeFilter['category'],
    scopeKind: sp.get('scopeKind') ?? undefined, tag: sp.get('tag') ?? undefined, status: sp.get('status') ?? undefined };
}

async function governance(ctx: RouteContext, seg: string[], service: N1KnowledgeService) {
  const [, , resource, id, action] = seg;
  const path = seg.length === 3 ? resource : seg.length === 5 ? `${resource}/${action}` : '';
  const reads = new Map<string, () => Promise<unknown>>([
    ['tree', () => service.getKnowledgeTree(filters(ctx.sp))], ['tags', () => service.listKnowledgeTags()],
    ['trash', () => service.listTrashDocs()], ['broken-links', () => service.checkKnowledgeBrokenLinks()],
    ['batches', () => service.listKnowledgeBatches()],
  ]);
  const read = reads.get(path);
  if (ctx.method === 'GET' && read) {
    if (ctx.requireOwner()) ctx.sendJson(200, true, await read(), null);
    return true;
  }
  if (ctx.method !== 'POST' || !['docs','memories','items/visibility','trash/restore','trash/purge',
    'batches/rollback','rebuild-links','backfill-tags'].includes(path)) return false;
  if (!ctx.requireOwner()) return true;
  const parsed = await ctx.readJsonBodyOrReply();
  if (!parsed) return true;
  const b = parsed.body, { actor, attr } = ownerAttribution(ctx, b);
  let result: unknown;
  switch (path) {
    case 'docs': result = await service.createKnowledgeDoc({ title: b.title as string, relPath: b.relPath as string,
      bodyMarkdown: b.bodyMarkdown as string,
      ...(typeof b.sourceDocId === 'string' && b.sourceDocId.trim() ? { sourceDocId: b.sourceDocId.trim() } : {}),
      ...(typeof b.aiVisible === 'boolean' ? { aiVisible: b.aiVisible } : {}) }, actor, attr); break;
    case 'memories': result = await service.createKnowledgeMemory(b as unknown as N1KnowledgeMemoryInput, actor,
      ctx.panelAttribution(ctx.isOwner, actor, 'human_gate:memory.write')); break;
    case 'items/visibility': await service.setDocumentAiVisible(id!, b.visible as boolean, actor, attr); break;
    case 'trash/restore': result = await service.restoreTrashedDoc(id!, actor, attr); break;
    case 'trash/purge':
      if (b.confirm !== true) return badInput(ctx, 'PURGE_CONFIRM_REQUIRED', '请先确认永久删除');
      await service.purgeTrashedDoc(id!, actor, attr); break;
    case 'batches/rollback': result = await service.rollbackKnowledgeBatch(id!, actor, attr); break;
    case 'rebuild-links': result = await service.rebuildGraphLinks(actor, attr); break;
    case 'backfill-tags': result = await service.backfillKnowledgeTags(actor, attr); break;
  }
  ctx.sendJson(200, true, result ?? { done: true }, null);
  return true;
}

async function corpusRoute(ctx: RouteContext, action: string, service: N1KnowledgeService) {
  const { sp, method } = ctx;
  // 语料可能包含个人原话；查询和写入都必须是通过认证的本人。
  if (!ctx.requireOwner()) return true;
  const str = (name: string) => sp.get(name) ?? undefined;
  const num = (name: string) => sp.has(name) ? Number(sp.get(name)) : undefined;
  const flag = (name: string) => ['true', '1'].includes(str(name) ?? '');
  const volumeId = str('volumeId');
  const input: N1CorpusQuery = { host: str('host'), projectId: str('projectId'), botId: str('botId'),
    includeAnalyst: flag('includeAnalyst'), includeSubagents: flag('includeSubagents'), includeCold: flag('includeCold'),
    from: str('from'), to: str('to'), timeBucket: str('timeBucket') as N1CorpusQuery['timeBucket'],
    verdict: str('verdict') as N1CorpusQuery['verdict'], cursor: str('cursor'), limit: num('limit') };
  let data: unknown;
  if (method === 'GET') {
    switch (action) {
      case 'facets': data = await service.getCorpusFacets(input); break;
      case 'sessions': data = await service.listCorpusSessions(input); break;
      case 'search': data = await service.searchCorpus({ ...input, q: str('q') ?? '' }); break;
      case 'segment': data = await service.getCorpusSegment({ volumeId, segmentId: num('segmentId') ?? 0 }); break;
      case 'transcript': data = await service.getCorpusTranscript({ volumeId, sessionId: str('sessionId') ?? '',
        host: str('host') ?? '', before: num('before'), after: num('after'), anchorSegmentId: num('anchorSegmentId'),
        includeTools: flag('includeTools'), limit: input.limit }); break;
      default: return false;
    }
  } else if (method === 'POST' && (action === 'excerpt' || action === 'resource')) {
    const parsed = await ctx.readJsonBodyOrReply();
    if (!parsed) return true;
    const b = parsed.body;
    const ref = { segmentId: b.segmentId as number, volumeId: b.volumeId as string | undefined, title: b.title as string | undefined };
    data = action === 'excerpt' ? await service.excerptCorpusToMemory({ ...ref, text: b.text as string | undefined })
      : await service.proposeCorpusResource({ ...ref, location: b.location as string | undefined });
  } else return false;
  ctx.sendJson(200, true, data, null);
  return true;
}

/** Stage N1 knowledge-memory and partner-BOT routes. */
export async function handleN1KnowledgeBotRoutes(rctx: RouteContext): Promise<boolean> {
  const { method, subpath } = rctx;
  const seg = partsOf(subpath);

  // `/n1/bots/options` belongs to the project spine route and must pass through untouched.
  if (method === "GET" && subpath === "/n1/bots/options") return false;

  try {
    const knowledge = new N1KnowledgeService(rctx.deps.engine, rctx.deps.controlDb, { library: rctx.deps.library });
    if (seg[0] === 'n1' && seg[1] === 'knowledge') {
      if (seg.length === 4 && seg[2] === 'corpus') return await corpusRoute(rctx, seg[3]!, knowledge);
      if (seg[2] === 'items' && method === 'GET' && (['category', 'status', 'tag', 'scopeKind'].some(k => rctx.sp.has(k)))
        && !rctx.requireOwner()) return true;
      if (await governance(rctx, seg, knowledge)) return true;
    }
    const bots = new N1BotOverviewService(rctx.deps.engine, rctx.deps.controlDb);

    if (method === "GET" && subpath === "/n1/knowledge/graph") {
      if (!rctx.requireOwner()) return true;
      const maxRaw = rctx.sp.get("maxPerSide");
      rctx.sendJson(200, true, await knowledge.getKnowledgeGraphV3({
        kDepth: normalizeGraphDepth(rctx.sp.get("kDepth"), "all"),
        mDepth: normalizeGraphDepth(rctx.sp.get("mDepth"), "all"),
        kFocus: rctx.sp.get("kFocus") ?? undefined,
        mFocus: rctx.sp.get("mFocus") ?? undefined,
        maxPerSide: maxRaw === null ? undefined : clampGraphMaxPerSide(maxRaw),
      }), null);
      return true;
    }
    if (method === "GET" && seg.length === 3 && seg[0] === "n1" && seg[1] === "knowledge" && seg[2] === "items") {
      if (!rctx.requireOwner()) return true;
      rctx.sendJson(200, true, await knowledge.listReaderItems({
        side: rctx.sp.get("side") === "knowledge" || rctx.sp.get("side") === "memory" ? rctx.sp.get("side") as "knowledge" | "memory" : undefined,
        ...filters(rctx.sp),
        directory: rctx.sp.get("directory") ?? undefined,
      }), null);
      return true;
    }
    if (method === "GET" && seg.length === 4 && seg[0] === "n1" && seg[1] === "knowledge" && seg[2] === "items") {
      if (!rctx.requireOwner()) return true;
      const detail = await knowledge.getReaderItem(seg[3]!);
      rctx.sendJson(200, true, detail, null);
      return true;
    }
    if (method === "GET" && seg.length === 5 && seg[0] === "n1" && seg[1] === "knowledge" && seg[2] === "items" && seg[4] === "provenance") {
      if (!rctx.requireOwner()) return true;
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
      if (!sourceId || !text.trim()) return badInput(rctx, "INVALID_EXCERPT", "请选择原文并填写摘录内容");
      rctx.sendJson(200, true, await knowledge.excerptToMemory({ sourceId, text, title }), null);
      return true;
    }
    if (method === "POST" && subpath === "/n1/knowledge/review") {
      if (!rctx.requireOwner()) return true;
      const parsed = await rctx.readJsonBodyOrReply();
      if (!parsed) return true;
      const memoryId = typeof parsed.body.memoryId === "string" ? parsed.body.memoryId : "";
      const action = parsed.body.action === "approve" || parsed.body.action === "reject" ? parsed.body.action : null;
      if (!memoryId || !action) return badInput(rctx, "INVALID_REVIEW_INPUT", "请选择要核对的记忆和处理方式");
      const { actor, attr } = ownerAttribution(rctx, parsed.body);
      await knowledge.reviewMemoryItem({ memoryId, action }, actor, attr);
      rctx.sendJson(200, true, { reviewed: true }, null);
      return true;
    }
    if (method === "PUT" && seg.length === 4 && seg[0] === "n1" && seg[1] === "knowledge" && seg[2] === "items") {
      if (!rctx.requireOwner()) return true;
      const parsed = await rctx.readJsonBodyOrReply();
      if (!parsed) return true;
      if (typeof parsed.body.bodyMarkdown !== "string") return badInput(rctx, "INVALID_DOCUMENT_BODY", "请填写正文");
      const { actor, attr } = ownerAttribution(rctx, parsed.body);
      rctx.sendJson(200, true, await knowledge.updateReaderDocument(seg[3]!, parsed.body.bodyMarkdown,
        parsed.body.expectedBase as N1DocumentBase, actor, attr), null);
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
