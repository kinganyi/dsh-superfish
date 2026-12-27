// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { handleW3KnowledgeRoutes } from '../src/host/routes/w3-knowledge-routes.ts';
import type { RouteContext } from '../src/host/route-helpers.ts';

type Response = { status: number; ok: boolean; data: unknown; error: unknown };

function ctx(subpath: string, method = 'GET', isOwner = true) {
  const responses: Response[] = [];
  const engine = {
    listMissingVaultDocs: vi.fn(() => ({ ok: true, data: [{ docId: 'd1', title: '缺失稿' }], effects: [] })),
    restoreMissingVaultDoc: vi.fn(() => ({ ok: true, data: { restoredVersion: 2 }, effects: [] })),
    confirmDeleteMissingVaultDoc: vi.fn(() => ({ ok: true, data: { deleted: true }, effects: [] })),
  };
  const rctx = {
    method, subpath, isOwner, deps: { engine, controlDb: undefined }, engine, sp: new URLSearchParams(),
    requireOwner: () => isOwner ? true : (responses.push({ status: 403, ok: false, data: null, error: { code: 'OWNER_REQUIRED' } }), false),
    readJsonBodyOrReply: async () => ({ body: { reason: 'x' }, rawText: '{}' }),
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
});
