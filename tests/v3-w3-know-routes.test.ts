// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { handleW3KnowledgeRoutes } from '../src/host/routes/w3-knowledge-routes.ts';
import { N1KnowledgeService } from '../src/app/knowledge/n1-knowledge-service.ts';
import type { RouteContext } from '../src/host/route-helpers.ts';

type Response = { status: number; ok: boolean; data: unknown; error: unknown };

function ctx(subpath: string, method = 'GET', isOwner = true, body: Record<string, unknown> = { reason: 'x' }) {
  const responses: Response[] = [];
  const engine = {
    listMissingVaultDocs: vi.fn(() => ({ ok: true, data: [{ docId: 'd1', title: '缺失稿' }], effects: [] })),
    restoreMissingVaultDoc: vi.fn(() => ({ ok: true, data: { restoredVersion: 2 }, effects: [] })),
    confirmDeleteMissingVaultDoc: vi.fn(() => ({ ok: true, data: { deleted: true }, effects: [] })),
  };
  const rctx = {
    method, subpath, isOwner, deps: { engine, controlDb: undefined }, engine, sp: new URLSearchParams(),
    requireOwner: () => isOwner ? true : (responses.push({ status: 403, ok: false, data: null, error: { code: 'OWNER_REQUIRED' } }), false),
    readJsonBodyOrReply: async () => ({ body, rawText: '{}' }),
    respondDomain: async (result: { ok: boolean; data: unknown }) => { responses.push({ status: result.ok ? 200 : 400, ok: result.ok, data: result.data, error: null }); },
    sendJson: (status: number, ok: boolean, data: unknown, error: unknown) => responses.push({ status, ok, data, error }),
    actorFromBody: () => 'human:owner', panelAttribution: () => ({ actorKind: 'human', attribution: {} }),
  } as unknown as RouteContext;
  return { rctx, responses, engine };
}

describe('w3-knowledge-routes 挂载契约', () => {
  it('非 /n1/knowledge/w3 前缀返回 false 不吞相邻路由（items/graph 等）', async () => {
    for (const path of ['/n1/knowledge/items', '/n1/knowledge/graph', '/n1/knowledge/items/doc-1/provenance', '/n1/knowledge/w30']) {
      const c = ctx(path); expect(await handleW3KnowledgeRoutes(c.rctx)).toBe(false); expect(c.responses).toHaveLength(0);
    }
  });
  it('owner 门禁：非 owner 403 且不调用 engine', async () => {
    const c = ctx('/n1/knowledge/w3/missing-docs', 'GET', false);
    expect(await handleW3KnowledgeRoutes(c.rctx)).toBe(true);
    expect(c.responses[0]?.status).toBe(403);
    expect(c.engine.listMissingVaultDocs).not.toHaveBeenCalled();
  });
  it('GET missing-docs → engine.listMissingVaultDocs；POST restore → engine.restoreMissingVaultDoc', async () => {
    const list = ctx('/n1/knowledge/w3/missing-docs');
    expect(await handleW3KnowledgeRoutes(list.rctx)).toBe(true);
    expect(list.engine.listMissingVaultDocs).toHaveBeenCalledTimes(1);
    expect(list.responses[0]?.status).toBe(200);
    const restore = ctx('/n1/knowledge/w3/missing-docs/d1/restore', 'POST');
    expect(await handleW3KnowledgeRoutes(restore.rctx)).toBe(true);
    expect(restore.engine.restoreMissingVaultDoc).toHaveBeenCalledTimes(1);
  });
  it('未知 w3 子路由返回 404 业务错误', async () => {
    const c = ctx('/n1/knowledge/w3/nope');
    expect(await handleW3KnowledgeRoutes(c.rctx)).toBe(true);
    expect(c.responses[0]?.status).toBe(404);
    expect((c.responses[0]?.error as { code?: string }).code).toBe('W3_KNOWLEDGE_NOT_FOUND');
  });
  it('confirm-delete 缺 confirmPermanent/原因 → 400 且不调用 engine.confirmDeleteMissingVaultDoc', async () => {
    for (const body of [
      { reason: '有原因', confirmVersionCount: 1 },
      { confirmPermanent: true, confirmVersionCount: 1 },
      { confirmPermanent: true, reason: '有原因', confirmVersionCount: '1' },
    ]) {
      const c = ctx('/n1/knowledge/w3/missing-docs/d1/confirm-delete', 'POST', true, body);
      expect(await handleW3KnowledgeRoutes(c.rctx)).toBe(true);
      expect(c.responses[0]?.status).toBe(400);
      expect(c.engine.confirmDeleteMissingVaultDoc).not.toHaveBeenCalled();
    }
  });
  it('confirm-delete 合法请求带齐 confirmPermanent/confirmVersionCount/reason 后才调用 engine', async () => {
    const c = ctx('/n1/knowledge/w3/missing-docs/d1/confirm-delete', 'POST', true, {
      confirmPermanent: true, confirmVersionCount: 3, reason: '已核对', actor: 'evil:boss',
    });
    const countSpy = vi.spyOn(N1KnowledgeService.prototype, 'countMissingDocVersions').mockReturnValue(3);
    expect(await handleW3KnowledgeRoutes(c.rctx)).toBe(true);
    expect(c.engine.confirmDeleteMissingVaultDoc).toHaveBeenCalledTimes(1);
    expect(c.engine.confirmDeleteMissingVaultDoc.mock.calls[0]?.[2]).toBe('human:owner');
    countSpy.mockRestore();
  });
  it('confirmVersionCount 与真实快照数不一致 → 409，不调用 engine', async () => {
    const c = ctx('/n1/knowledge/w3/missing-docs/d1/confirm-delete', 'POST', true, {
      confirmPermanent: true, confirmVersionCount: 1, reason: '已核对',
    });
    const countSpy = vi.spyOn(N1KnowledgeService.prototype, 'countMissingDocVersions').mockReturnValue(4);
    expect(await handleW3KnowledgeRoutes(c.rctx)).toBe(true);
    expect(c.responses[0]?.status).toBe(409);
    expect((c.responses[0]?.error as { code?: string }).code).toBe('VAULT_VERSION_COUNT_CHANGED');
    expect(c.engine.confirmDeleteMissingVaultDoc).not.toHaveBeenCalled();
    countSpy.mockRestore();
  });
});
