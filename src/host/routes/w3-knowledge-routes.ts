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
import {
  citeVaultTextToSteering,
  createVaultStudyMemoryLink,
  createVaultStudyRevisionProposal,
  generateVaultScribeDraft,
  listVaultStudyVersions,
  readVaultStudyVersionContent,
  relinkVaultStudyDoc,
  restoreVaultStudyVersion,
  type VaultStudyResult,
} from '../../app/knowledge/vault-study-extras.ts';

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

async function replyStudy<T>(rctx: RouteContext, result: VaultStudyResult<T>): Promise<void> {
  if (!result.ok) {
    if (result.effects && result.effects.length > 0) {
      try { await rctx.outbox.flush(result.effects); } catch { /* best effort */ }
    }
    rctx.sendJson(result.status, false, null, { code: result.code, message: result.message });
    return;
  }
  if (result.effects.length > 0) {
    try { await rctx.outbox.flush(result.effects); } catch { /* best effort, same as respondDomain */ }
  }
  rctx.sendJson(200, true, result.data, null);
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
      const result = rctx.deps.engine.restoreMissingVaultDoc(rest[1]!, actor, rctx.panelAttribution(rctx.isOwner, actor));
      if (!result.ok && (result.code === 'VAULT_RESTORE_TARGET_EXISTS' || result.code === 'VAULT_DOC_NOT_MISSING')) {
        rctx.sendJson(409, false, null, { code: result.code, message: result.message });
        return true;
      }
      await rctx.respondDomain(result);
      return true;
    }
    if (rctx.method === 'POST' && rest.length === 3 && rest[0] === 'missing-docs' && rest[2] === 'confirm-delete') {
      const parsed = await rctx.readJsonBodyOrReply();
      if (!parsed) return true;
      if (parsed.body.confirmPermanent !== true) {
        return fail(rctx, new N1KnowledgeError('VAULT_CONFIRM_PERMANENT_REQUIRED', '永久删除缺失记录需要显式确认：确认将永久删除后才会执行（confirmPermanent: true）', 400));
      }
      const reason = typeof parsed.body.reason === 'string' ? parsed.body.reason.trim() : '';
      if (!reason) {
        return fail(rctx, new N1KnowledgeError('VAULT_CONFIRM_REASON_REQUIRED', '请填写确认永久删除的原因（reason 不能为空）', 400));
      }
      if (!Number.isInteger(parsed.body.confirmVersionCount)) {
        return fail(rctx, new N1KnowledgeError('VAULT_CONFIRM_VERSION_COUNT_REQUIRED', '请确认要永久删除的历史快照数（confirmVersionCount 必须是整数）', 400));
      }
      const docId = rest[1]!;
      const service = new N1KnowledgeService(rctx.deps.engine, rctx.deps.controlDb);
      const currentCount = service.countMissingDocVersions(docId);
      if (currentCount === null) {
        return fail(rctx, new N1KnowledgeError('VAULT_VERSION_COUNT_UNAVAILABLE', '无法确认当前历史快照数，请稍后重试', 500));
      }
      if (currentCount !== Number(parsed.body.confirmVersionCount)) {
        rctx.sendJson(409, false, null, {
          code: 'VAULT_VERSION_COUNT_CHANGED',
          message: `该文档当前有 ${currentCount} 个历史快照，与你确认的 ${String(parsed.body.confirmVersionCount)} 个不一致，请刷新后重新确认`,
        });
        return true;
      }
      const actor = rctx.actorFromBody({}, rctx.isOwner);
      const result = rctx.deps.engine.confirmDeleteMissingVaultDoc(docId, reason, actor, rctx.panelAttribution(rctx.isOwner, actor));
      if (!result.ok && (result.code === 'VAULT_DOC_PRESENT_ON_DISK' || result.code === 'VAULT_DOC_NOT_MISSING')) {
        rctx.sendJson(409, false, null, { code: result.code, message: result.message });
        return true;
      }
      await rctx.respondDomain(result);
      return true;
    }
    if (rctx.method === 'POST' && rest.length === 3 && rest[0] === 'docs' && rest[2] === 'move') {
      const parsed = await rctx.readJsonBodyOrReply();
      if (!parsed) return true;
      const relPath = typeof parsed.body.relPath === 'string' ? parsed.body.relPath.trim() : '';
      if (!relPath) return fail(rctx, new N1KnowledgeError('INVALID_VAULT_PATH', '请填写新的相对路径', 400));
      const expectedRelPathRaw = typeof parsed.body.expectedRelPath === 'string' ? parsed.body.expectedRelPath.trim() : '';
      const expectedRelPath = expectedRelPathRaw ? expectedRelPathRaw : undefined;
      const baseVersion = typeof parsed.body.baseVersion === 'number' && Number.isInteger(parsed.body.baseVersion)
        ? parsed.body.baseVersion : undefined;
      const actor = rctx.actorFromBody({}, rctx.isOwner);
      const service = new N1KnowledgeService(rctx.deps.engine, rctx.deps.controlDb);
      const item = await service.moveReaderDocument(
        `doc:${rest[1]!}`,
        relPath,
        actor,
        rctx.panelAttribution(rctx.isOwner, actor),
        { ...(expectedRelPath !== undefined ? { expectedRelPath } : {}), ...(baseVersion !== undefined ? { baseVersion } : {}) },
      );
      rctx.sendJson(200, true, item, null);
      return true;
    }
    if (rctx.method === 'GET' && rest.length === 2 && rest[0] === 'study' && rest[1] === 'versions') {
      await replyStudy(rctx, listVaultStudyVersions(
        { engine: rctx.deps.engine, memoryDb: rctx.deps.memoryDb, controlDb: rctx.deps.controlDb },
        rctx.sp.get('docId') ?? '',
      ));
      return true;
    }
    if (rctx.method === 'GET' && rest.length === 3 && rest[0] === 'study' && rest[1] === 'versions' && rest[2] === 'content') {
      await replyStudy(rctx, readVaultStudyVersionContent(
        { engine: rctx.deps.engine, memoryDb: rctx.deps.memoryDb, controlDb: rctx.deps.controlDb },
        rctx.sp.get('docId') ?? '',
        rctx.sp.get('version') ?? '',
      ));
      return true;
    }
    if (rctx.method === 'POST' && rest.length === 3 && rest[0] === 'study' && rest[1] === 'versions' && rest[2] === 'restore') {
      const parsed = await rctx.readJsonBodyOrReply();
      if (!parsed) return true;
      const actor = rctx.actorFromBody({}, rctx.isOwner);
      await replyStudy(rctx, restoreVaultStudyVersion(
        { engine: rctx.deps.engine, memoryDb: rctx.deps.memoryDb, controlDb: rctx.deps.controlDb },
        parsed.body,
        actor,
        rctx.panelAttribution(rctx.isOwner, actor),
      ));
      return true;
    }
    if (rctx.method === 'GET' && rest.length === 2 && rest[0] === 'study' && rest[1] === 'broken-links') {
      await rctx.respondDomain(rctx.deps.engine.listVaultBrokenLinks());
      return true;
    }
    if (rctx.method === 'POST' && rest.length === 2 && rest[0] === 'study' && rest[1] === 'relink') {
      const parsed = await rctx.readJsonBodyOrReply();
      if (!parsed) return true;
      const actor = rctx.actorFromBody({}, rctx.isOwner);
      await replyStudy(rctx, relinkVaultStudyDoc(
        { engine: rctx.deps.engine, memoryDb: rctx.deps.memoryDb, controlDb: rctx.deps.controlDb },
        parsed.body,
        actor,
        rctx.panelAttribution(rctx.isOwner, actor),
      ));
      return true;
    }
    if (rctx.method === 'POST' && rest.length === 2 && rest[0] === 'study' && rest[1] === 'scribe-draft') {
      const parsed = await rctx.readJsonBodyOrReply();
      if (!parsed) return true;
      const abortController = new AbortController();
      const resLike = rctx.res as unknown as { on?: (ev: string, cb: () => void) => void; removeListener?: (ev: string, cb: () => void) => void; writableEnded?: boolean } | undefined;
      const onClose = () => { if (resLike?.writableEnded !== true) abortController.abort(); };
      try {
        if (typeof resLike?.on === 'function') resLike.on('close', onClose);
        await replyStudy(rctx, await generateVaultScribeDraft(
          { engine: rctx.deps.engine, llm: rctx.deps.llm, agentDefaultModel: rctx.deps.agentDefaultModel },
          parsed.body,
          abortController.signal,
        ));
      } finally {
        try { resLike?.removeListener?.('close', onClose); } catch { /* ignore cleanup error */ }
      }
      return true;
    }
    if (rctx.method === 'POST' && rest.length === 2 && rest[0] === 'study' && rest[1] === 'revision-proposal') {
      const parsed = await rctx.readJsonBodyOrReply();
      if (!parsed) return true;
      const actor = rctx.actorFromBody({}, rctx.isOwner);
      await replyStudy(rctx, createVaultStudyRevisionProposal(
        { engine: rctx.deps.engine, memoryDb: rctx.deps.memoryDb, controlDb: rctx.deps.controlDb },
        parsed.body,
        actor,
        rctx.panelAttribution(rctx.isOwner, actor),
      ));
      return true;
    }
    if (rctx.method === 'POST' && rest.length === 2 && rest[0] === 'study' && rest[1] === 'memory-links') {
      const parsed = await rctx.readJsonBodyOrReply();
      if (!parsed) return true;
      const actor = rctx.actorFromBody({}, rctx.isOwner);
      await replyStudy(rctx, createVaultStudyMemoryLink({ engine: rctx.deps.engine }, parsed.body, actor));
      return true;
    }
    if (rctx.method === 'POST' && rest.length === 2 && rest[0] === 'study' && rest[1] === 'cite-to-steering') {
      const parsed = await rctx.readJsonBodyOrReply();
      if (!parsed) return true;
      const actor = rctx.actorFromBody({}, rctx.isOwner);
      await replyStudy(rctx, citeVaultTextToSteering(
        { engine: rctx.deps.engine, memoryDb: rctx.deps.memoryDb },
        parsed.body,
        actor,
        rctx.panelAttribution(rctx.isOwner, actor),
      ));
      return true;
    }
    rctx.sendJson(404, false, null, { code: 'W3_KNOWLEDGE_NOT_FOUND', message: '未知的知识查阅路由' });
    return true;
  } catch (error) {
    return fail(rctx, error);
  }
}
