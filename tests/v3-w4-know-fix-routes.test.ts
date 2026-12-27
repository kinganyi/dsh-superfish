// @vitest-environment node
/**
 * W4 知识存储安全修复 · w3 路由层显式确认 / 状态码映射复现用例（R1 / R2 / R5+O1）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleW3KnowledgeRoutes } from '../src/host/routes/w3-knowledge-routes.ts';
import { N1KnowledgeService } from '../src/app/knowledge/n1-knowledge-service.ts';
import type { RouteContext } from '../src/host/route-helpers.ts';

type Response = { status: number; ok: boolean; data: unknown; error: unknown };

function ctx(subpath: string, method = 'GET', body: Record<string, unknown> = {}, isOwner = true) {
  const responses: Response[] = [];
  const engine = {
    listMissingVaultDocs: vi.fn(() => ({ ok: true, data: [{ docId: 'd1', title: '缺失稿' }], effects: [] })),
    restoreMissingVaultDoc: vi.fn(() => ({ ok: true, data: { restoredVersion: 2 }, effects: [] })),
    confirmDeleteMissingVaultDoc: vi.fn(() => ({ ok: true, data: { deleted: true }, effects: [] })),
    moveVaultDoc: vi.fn(() => ({ ok: true, data: { docId: 'd1' }, effects: [] })),
    getVaultDocDetail: vi.fn(() => ({ ok: true, data: { docId: 'd1', relPath: '新/路径.md', title: '标题', currentVersion: 1, presence: 'present', aiVisible: true, tags: [], updatedAt: '2026-12-27T00:00:00.000Z', body: '正文', contentSha256: 'a'.repeat(64), outgoingLinks: [], backlinks: [], frontmatter: {} } })),
  };
  const rctx = {
    method, subpath, isOwner, deps: { engine, controlDb: undefined }, engine, sp: new URLSearchParams(),
    requireOwner: () => isOwner ? true : (responses.push({ status: 403, ok: false, data: null, error: { code: 'OWNER_REQUIRED' } }), false),
    readJsonBodyOrReply: async () => ({ body, rawText: JSON.stringify(body) }),
    respondDomain: async (result: { ok: boolean; data: unknown; code?: string; message?: string }) => {
      responses.push({ status: result.ok ? 200 : 400, ok: result.ok, data: result.data, error: null });
    },
    sendJson: (status: number, ok: boolean, data: unknown, error: unknown) => responses.push({ status, ok, data, error }),
    actorFromBody: (b: Record<string, unknown>) => (typeof b.actor === 'string' && b.actor.trim() ? b.actor.trim() : 'owner'),
    panelAttribution: () => ({ actorKind: 'human', attribution: {} }),
  } as unknown as RouteContext;
  return { rctx, responses, engine };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('W4 w3 路由 · R1 还原冲突 409', () => {
  it('engine 返回 VAULT_RESTORE_TARGET_EXISTS 时明确 409 而不是 400', async () => {
    const c = ctx('/n1/knowledge/w3/missing-docs/d1/restore', 'POST', {});
    c.engine.restoreMissingVaultDoc.mockReturnValue({ ok: false, code: 'VAULT_RESTORE_TARGET_EXISTS', message: '目标已存在' });
    await handleW3KnowledgeRoutes(c.rctx);
    expect(c.responses[0]?.status).toBe(409);
    expect((c.responses[0]?.error as { code?: string })?.code).toBe('VAULT_RESTORE_TARGET_EXISTS');
  });
  it('engine 返回 VAULT_DOC_NOT_MISSING 时明确 409', async () => {
    const c = ctx('/n1/knowledge/w3/missing-docs/d1/restore', 'POST', {});
    c.engine.restoreMissingVaultDoc.mockReturnValue({ ok: false, code: 'VAULT_DOC_NOT_MISSING', message: '并非缺失' });
    await handleW3KnowledgeRoutes(c.rctx);
    expect(c.responses[0]?.status).toBe(409);
  });
});

describe('W4 w3 路由 · R2 确认删除缺确认参数 400 且不调用 engine', () => {
  it('缺 confirmPermanent → 400 且 engine.confirmDeleteMissingVaultDoc 未调用', async () => {
    const c = ctx('/n1/knowledge/w3/missing-docs/d1/confirm-delete', 'POST', { reason: '凑数原因', confirmVersionCount: 1 });
    await handleW3KnowledgeRoutes(c.rctx);
    expect(c.responses[0]?.status).toBe(400);
    expect(c.engine.confirmDeleteMissingVaultDoc).not.toHaveBeenCalled();
  });
  it('缺 reason → 400 且不调用 engine（不再自动默认理由）', async () => {
    const c = ctx('/n1/knowledge/w3/missing-docs/d1/confirm-delete', 'POST', { confirmPermanent: true, confirmVersionCount: 1 });
    await handleW3KnowledgeRoutes(c.rctx);
    expect(c.responses[0]?.status).toBe(400);
    expect(c.engine.confirmDeleteMissingVaultDoc).not.toHaveBeenCalled();
  });
  it('confirmVersionCount 非整数 → 400 且不调用 engine', async () => {
    const c = ctx('/n1/knowledge/w3/missing-docs/d1/confirm-delete', 'POST', { confirmPermanent: true, reason: '原因', confirmVersionCount: '1' });
    await handleW3KnowledgeRoutes(c.rctx);
    expect(c.responses[0]?.status).toBe(400);
    expect(c.engine.confirmDeleteMissingVaultDoc).not.toHaveBeenCalled();
  });
  it('confirmVersionCount 与真实快照数不一致 → 409 VAULT_VERSION_COUNT_CHANGED 并给出当前数', async () => {
    const c = ctx('/n1/knowledge/w3/missing-docs/d1/confirm-delete', 'POST', { confirmPermanent: true, reason: '原因', confirmVersionCount: 1 });
    vi.spyOn(N1KnowledgeService.prototype, 'countMissingDocVersions').mockReturnValue(3);
    await handleW3KnowledgeRoutes(c.rctx);
    expect(c.responses[0]?.status).toBe(409);
    expect((c.responses[0]?.error as { code?: string })?.code).toBe('VAULT_VERSION_COUNT_CHANGED');
    expect(JSON.stringify(c.responses[0])).toContain('3');
    expect(c.engine.confirmDeleteMissingVaultDoc).not.toHaveBeenCalled();
  });
  it('合法确认透传 reason/confirmVersionCount，actor 只取已验证 owner 不采信 body.actor', async () => {
    const c = ctx('/n1/knowledge/w3/missing-docs/d1/confirm-delete', 'POST', {
      confirmPermanent: true, reason: '  已核对  ', confirmVersionCount: 3, actor: 'evil:boss',
    });
    vi.spyOn(N1KnowledgeService.prototype, 'countMissingDocVersions').mockReturnValue(3);
    await handleW3KnowledgeRoutes(c.rctx);
    expect(c.engine.confirmDeleteMissingVaultDoc).toHaveBeenCalledTimes(1);
    const args = c.engine.confirmDeleteMissingVaultDoc.mock.calls[0] as unknown[];
    expect(args[0]).toBe('d1');
    expect(args[1]).toBe('已核对');
    expect(args[2]).toBe('owner');
  });
  it('engine 返回 VAULT_DOC_PRESENT_ON_DISK → 409', async () => {
    const c = ctx('/n1/knowledge/w3/missing-docs/d1/confirm-delete', 'POST', { confirmPermanent: true, reason: '原因', confirmVersionCount: 3 });
    vi.spyOn(N1KnowledgeService.prototype, 'countMissingDocVersions').mockReturnValue(3);
    c.engine.confirmDeleteMissingVaultDoc.mockReturnValue({ ok: false, code: 'VAULT_DOC_PRESENT_ON_DISK', message: '磁盘已回盘' });
    await handleW3KnowledgeRoutes(c.rctx);
    expect(c.responses[0]?.status).toBe(409);
  });
});

describe('W4 w3 路由 · R5+O1 move 透传基线与归因', () => {
  it('move 分支把 expectedRelPath/baseVersion 传下去，actor 不用 body.actor，并传 panelAttribution', async () => {
    const spy = vi.spyOn(N1KnowledgeService.prototype, 'moveReaderDocument').mockResolvedValue({ id: 'doc:d1' } as never);
    const c = ctx('/n1/knowledge/w3/docs/d1/move', 'POST', { relPath: '新/路径.md', expectedRelPath: '旧/路径.md', baseVersion: 2, actor: 'evil:boss' });
    await handleW3KnowledgeRoutes(c.rctx);
    expect(spy).toHaveBeenCalledTimes(1);
    const args = spy.mock.calls[0] as unknown[];
    expect(args[0]).toBe('doc:d1');
    expect(args[1]).toBe('新/路径.md');
    expect(args[2]).toBe('owner');
    expect(args[4]).toEqual({ expectedRelPath: '旧/路径.md', baseVersion: 2 });
    expect(c.responses[0]?.status).toBe(200);
  });
});
