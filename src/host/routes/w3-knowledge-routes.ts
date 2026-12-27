/**
 * W3 知识记忆页新增路由（PM 挂载说明）。
 * 前缀：/superfish/api 之下、subpath 以 `/n1/knowledge/w3` 开头（本文件只认这个前缀，不命中返回 false）。
 * 导出：`export async function handleW3KnowledgeRoutes(rctx: RouteContext): Promise<boolean>`
 * 挂载：panel-routes.ts 的 DOMAIN_ROUTES 中、`handleN1KnowledgeBotRoutes` 之后（或之前均可，前缀不重叠）。
 * 全部先 `rctx.requireOwner()`（owner 门禁）；不命中时返回 false，绝不吞相邻路由。
 * 路由：
 *   GET  /n1/knowledge/w3/missing-docs
 *   POST /n1/knowledge/w3/missing-docs/:docId/restore
 *   POST /n1/knowledge/w3/missing-docs/:docId/confirm-delete   { reason? }
 *   POST /n1/knowledge/w3/docs/:docId/move                     { relPath }
 */
import type { RouteContext } from '../route-helpers.ts';
import { N1KnowledgeError, N1KnowledgeService } from '../../app/knowledge/n1-knowledge-service.ts';

export const W3_KNOWLEDGE_ROUTE_PREFIX = '/n1/knowledge/w3';

function partsOf(subpath: string): string[] {
  return subpath.split('/').filter(Boolean).map(part => {
    try { return decodeURIComponent(part); } catch { return part; }
  });
}

function fail(rctx: RouteContext, error: unknown): boolean {
  if (error instanceof N1KnowledgeError) {
    rctx.sendJson(error.status, false, null, { code: error.code, message: error.message });
    return true;
  }
  rctx.sendJson(500, false, null, { code: 'W3_KNOWLEDGE_FAILED', message: '知识查阅服务暂时不可用，请稍后重试' });
  return true;
}

export async function handleW3KnowledgeRoutes(rctx: RouteContext): Promise<boolean> {
  const subpath = rctx.subpath ?? '';
  if (subpath !== W3_KNOWLEDGE_ROUTE_PREFIX && !subpath.startsWith(`${W3_KNOWLEDGE_ROUTE_PREFIX}/`)) return false;
  if (!rctx.requireOwner()) return true;
  const rest = partsOf(subpath.slice(W3_KNOWLEDGE_ROUTE_PREFIX.length));
  try {
    if (rctx.method === 'GET' && rest.length === 1 && rest[0] === 'missing-docs') {
      await rctx.respondDomain(rctx.deps.engine.listMissingVaultDocs());
      return true;
    }
    if (rctx.method === 'POST' && rest.length === 3 && rest[0] === 'missing-docs' && rest[2] === 'restore') {
      const actor = rctx.actorFromBody({}, rctx.isOwner);
      await rctx.respondDomain(rctx.deps.engine.restoreMissingVaultDoc(rest[1]!, actor, rctx.panelAttribution(rctx.isOwner, actor)));
      return true;
    }
    if (rctx.method === 'POST' && rest.length === 3 && rest[0] === 'missing-docs' && rest[2] === 'confirm-delete') {
      const parsed = await rctx.readJsonBodyOrReply();
      if (!parsed) return true;
      const actor = rctx.actorFromBody(parsed.body, rctx.isOwner);
      const reason = typeof parsed.body.reason === 'string' && parsed.body.reason.trim() ? parsed.body.reason.trim() : 'owner_confirmed_delete';
      await rctx.respondDomain(rctx.deps.engine.confirmDeleteMissingVaultDoc(rest[1]!, reason, actor, rctx.panelAttribution(rctx.isOwner, actor)));
      return true;
    }
    if (rctx.method === 'POST' && rest.length === 3 && rest[0] === 'docs' && rest[2] === 'move') {
      const parsed = await rctx.readJsonBodyOrReply();
      if (!parsed) return true;
      const relPath = typeof parsed.body.relPath === 'string' ? parsed.body.relPath.trim() : '';
      if (!relPath) return fail(rctx, new N1KnowledgeError('INVALID_VAULT_PATH', '请填写新的相对路径', 400));
      const service = new N1KnowledgeService(rctx.deps.engine, rctx.deps.controlDb);
      const item = await service.moveReaderDocument(`doc:${rest[1]!}`, relPath, rctx.actorFromBody(parsed.body, rctx.isOwner));
      rctx.sendJson(200, true, item, null);
      return true;
    }
    rctx.sendJson(404, false, null, { code: 'W3_KNOWLEDGE_NOT_FOUND', message: '未知的知识查阅路由' });
    return true;
  } catch (error) {
    return fail(rctx, error);
  }
}
