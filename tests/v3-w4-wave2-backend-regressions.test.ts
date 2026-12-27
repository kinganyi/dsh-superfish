// @vitest-environment node
/**
 * 第二波 Kimi 独立复审（RED-1、ORANGE-1/3/6/8/9、YELLOW-2/3）防回归测试。
 * 全部基于真实 SqliteStorage + SuperfishEngine 临时隔离库验证，绝不只 mock 假绿。
 */
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteStorage } from '../src/storage/sqlite-storage.ts';
import { SuperfishEngine } from '../src/domain/engine.ts';
import { handleW3KnowledgeRoutes } from '../src/host/routes/w3-knowledge-routes.ts';
import { tryHandleMemoryVaultRoutes } from '../src/host/routes/memory-vault-routes.ts';
import type { RouteContext } from '../src/host/route-helpers.ts';
import { replaceVaultWikilinkTarget, listVaultStudyVersions, generateVaultScribeDraft } from '../src/app/knowledge/vault-study-extras.ts';

type Resp = { status: number; ok: boolean; data: unknown; error: unknown };
type World = { storage: SqliteStorage; engine: SuperfishEngine; root: string };
let activeWorld: World | null = null;

function makeWorld(): World {
  const root = mkdtempSync(join(tmpdir(), 'sf-wave2-backend-reg-'));
  const storage = SqliteStorage.open({ dataDir: root, memoryAccessRetention: false });
  const engine = new SuperfishEngine(storage);
  activeWorld = { storage, engine, root };
  return activeWorld;
}
afterEach(() => {
  vi.restoreAllMocks();
  try { activeWorld?.storage.close(); } catch { /* ignore */ }
  try { if (activeWorld?.root) rmSync(activeWorld.root, { recursive: true, force: true }); } catch { /* ignore */ }
  activeWorld = null;
});

function createDoc(w: World, relPath: string, content: string, aiVisible = true): string {
  const r = w.engine.createVaultDoc({ relPath, content, actorId: 'owner', aiVisible });
  if (!r.ok) throw new Error(r.message);
  return r.data.docId;
}
function detail(w: World, docId: string) {
  const r = w.engine.getVaultDocDetail(docId);
  if (!r.ok) throw new Error(r.message);
  return r.data;
}
function edit(w: World, docId: string, content: string) {
  const d = detail(w, docId);
  const r = w.engine.updateVaultDocContent(docId, { baseSha256: d.contentSha256, content, mode: 'source' }, 'owner');
  if (!r.ok) throw new Error(r.message);
}
function worldDeps(w: World) {
  return { engine: w.engine, memoryDb: w.storage.memoryDb, controlDb: w.storage.controlDb };
}
async function callStudy(w: World, sub: string, body: Record<string, unknown>, opts?: { extraDeps?: Record<string, unknown>; res?: unknown }) {
  const responses: Resp[] = [];
  const q = (body.__query ?? {}) as Record<string, unknown>;
  const rctx = {
    subpath: `/n1/knowledge/w3/study/${sub}`,
    method: body.__method ?? 'POST',
    sp: new URLSearchParams(Object.entries(q).map(([k, v]) => [k, String(v)])),
    query: body.__query ?? {},
    res: opts?.res ?? {},
    deps: { engine: w.engine, memoryDb: w.storage.memoryDb, controlDb: w.storage.controlDb, ...(opts?.extraDeps ?? {}) },
    requireOwner: () => true,
    readJsonBodyOrReply: async () => ({ body }),
    actorFromBody: () => 'owner',
    panelAttribution: () => ({ attribution: { actorKind: 'human', actorId: 'owner', onBehalfOf: 'owner', recordedBy: 'test', delegationRef: null } }),
    sendJson: (status: number, ok: boolean, data: unknown, error: unknown) => { responses.push({ status, ok, data, error }); return true; },
    outbox: { flush: async () => undefined },
    respondDomain: async (res: { ok: boolean; code?: string; message?: string }) => {
      if (!res.ok) responses.push({ status: 400, ok: false, data: null, error: { code: res.code, message: res.message } });
      else responses.push({ status: 200, ok: true, data: res, error: null });
    },
  } as unknown as RouteContext;
  await handleW3KnowledgeRoutes(rctx);
  return responses[0]!;
}

describe('RED-1 版本可见性精确归属（区间边界 + 哈希链版本事件，零迁移）', () => {
  it('场景 A：v1 公开建 → v1 生存期收紧为 false → 编辑 v2 → v2 开放 true → 恢复 v1 必须收紧为不可见', async () => {
    const w = makeWorld();
    const docId = createDoc(w, 'a.md', 'v1正文', true);
    w.engine.setVaultDocAiVisible(docId, false, 'owner');
    edit(w, docId, 'v2正文');
    w.engine.setVaultDocAiVisible(docId, true, 'owner');
    const r = await callStudy(w, 'versions/restore', { docId, targetVersion: 1, baseSha256: detail(w, docId).contentSha256 });
    expect(r.status).toBe(200);
    expect((r.data as { aiVisible: boolean }).aiVisible).toBe(false);
    expect(detail(w, docId).aiVisible).toBe(false);
  });

  it('场景 B：v2 生成后收紧 false，v3 后开放 true，恢复 v2 为不可见', async () => {
    const w = makeWorld();
    const docId = createDoc(w, 'b.md', 'v1', true);
    edit(w, docId, 'v2');
    w.engine.setVaultDocAiVisible(docId, false, 'owner');
    edit(w, docId, 'v3');
    w.engine.setVaultDocAiVisible(docId, true, 'owner');
    const r = await callStudy(w, 'versions/restore', { docId, targetVersion: 2, baseSha256: detail(w, docId).contentSha256 });
    expect(r.status).toBe(200);
    expect(detail(w, docId).aiVisible).toBe(false);
  });

  it('场景 C（外部改盘无 doc_edited 事件 + 私密 ingest v1）：恢复私密 v1 绝不泄露为可见，且外部改盘发哈希链版本事件', async () => {
    const w = makeWorld();
    const ing = w.engine.ingestVaultBatch({ sourceKind: 'markdown', actorId: 'owner', sourceLabel: '私密导入', files: [{ relPath: '私密/笔记.md', content: '# 私密v1\n', aiVisible: false }] });
    expect(ing.ok).toBe(true);
    const docId = (ing.ok ? ing.data.docIds[0]! : '')!;
    expect(detail(w, docId).aiVisible).toBe(false);

    // 外部改盘：直接写磁盘文件后调 getVaultDocDetail 触发 external 版本 v2
    const vaultRoot = w.storage.getStorageLocations().vaultRoot;
    writeFileSync(join(vaultRoot, '私密/笔记.md'), '# 外部改盘v2\n', 'utf8');
    const afterExt = detail(w, docId);
    expect(afterExt.currentVersion).toBe(2);
    // 哈希链上必须有带 version=2 的 vault.doc_version_captured 事件
    const ev = w.storage.controlDb.prepare("SELECT payload FROM sf_events WHERE type = 'vault.doc_version_captured' AND json_extract(subject, '$.id') = ? ORDER BY seq DESC LIMIT 1").get(docId) as { payload: string } | undefined;
    expect(ev).toBeTruthy();
    expect(JSON.parse(ev!.payload).version).toBe(2);

    // 在 v2 上开放可见
    w.engine.setVaultDocAiVisible(docId, true, 'owner');
    expect(detail(w, docId).aiVisible).toBe(true);

    // 恢复私密 v1：必须收紧为不可见
    const r = await callStudy(w, 'versions/restore', { docId, targetVersion: 1, baseSha256: detail(w, docId).contentSha256 });
    expect(r.status).toBe(200);
    expect(detail(w, docId).aiVisible).toBe(false);
    expect(readFileSync(join(vaultRoot, '私密/笔记.md'), 'utf8')).toContain('私密v1');
  });

  it('场景 D（公开 ingest 导入）：列表不误标私密，恢复不误收紧公开状态', async () => {
    const w = makeWorld();
    const ing = w.engine.ingestVaultBatch({ sourceKind: 'markdown', actorId: 'owner', sourceLabel: '公开导入', files: [{ relPath: '公开/公开.md', content: '# 公开v1\n', aiVisible: true }] });
    expect(ing.ok).toBe(true);
    const docId = ing.ok ? ing.data.docIds[0]! : '';
    const vr = listVaultStudyVersions(worldDeps(w), docId);
    expect(vr.ok).toBe(true);
    if (vr.ok) expect(vr.data.versions[0]!.aiVisible).toBe(true);

    // 改成 v2 后恢复 v1，可见性保持公开
    edit(w, docId, '# 公开v2\n');
    const r = await callStudy(w, 'versions/restore', { docId, targetVersion: 1, baseSha256: detail(w, docId).contentSha256 });
    expect(r.status).toBe(200);
    expect((r.data as { visibilityTightened: boolean }).visibilityTightened).toBe(false);
    expect(detail(w, docId).aiVisible).toBe(true);
  });
});

describe('ORANGE-1 / ORANGE-8 引用与修订来源有效性', () => {
  it('归档/废弃记忆、missing 文档拒绝引用；省略 sourceId 拒绝；正常 active 记忆版本文案干净', async () => {
    const w = makeWorld();
    const now = new Date().toISOString();
    const insertMem = (id: string, status: string, aiVis: number) => {
      w.storage.memoryDb.prepare(
        "INSERT INTO mem_entries (entry_id, kind, title, body, scope_kind, scope_id, status, ai_visible, visibility, content_hash, created_by_kind, created_by_id, trace_id, created_at, updated_at) VALUES (?, 'lesson', ?, '正文', 'role', 'role:t', ?, ?, 'scope', ?, 'human', 'owner', ?, ?, ?)",
      ).run(id, `标题-${id}`, status, aiVis, 'c'.repeat(64), `tr-${id}`, now, now);
    };
    insertMem('m_arch', 'archived', 1);
    insertMem('m_act', 'active', 1);

    const rArch = await callStudy(w, 'cite-to-steering', { projectKey: 'p', text: '引用', sourceId: 'mem:m_arch' });
    expect(rArch.status).toBe(404);

    const rOmit = await callStudy(w, 'cite-to-steering', { projectKey: 'p', text: '引用' });
    expect(rOmit.status).toBe(400);
    expect((rOmit.error as { code: string }).code).toBe('CITE_SOURCE_REQUIRED');

    const docId = createDoc(w, 'miss.md', '正文');
    w.storage.memoryDb.prepare("UPDATE vault_doc SET presence = 'missing' WHERE doc_id = ?").run(docId);
    const rMiss = await callStudy(w, 'cite-to-steering', { projectKey: 'p', text: '引用', sourceId: `doc:${docId}` });
    expect(rMiss.status).toBe(404);

    // deprecated 记忆同样拒绝引用
    insertMem('m_dep2', 'deprecated', 1);
    const rDep = await callStudy(w, 'cite-to-steering', { projectKey: 'p', text: '引用', sourceId: 'mem:m_dep2' });
    expect(rDep.status).toBe(404);

    // 正常 active 记忆：真实拦截 postRoomMessage 与 getProjectDetail，验证 200 且文案不拼 v现行 / vv
    let postedBody = '';
    vi.spyOn(w.engine, 'getProjectDetail').mockReturnValue({ ok: true, data: { steeringRoom: { roomId: 'r1' } } } as never);
    vi.spyOn(w.engine, 'postRoomMessage').mockImplementation((p: unknown) => {
      postedBody = String((p as { body?: string }).body ?? '');
      return { ok: true, data: { messageId: 'm1', roomId: 'r1', deliveryStatus: 'pending' }, effects: [] } as never;
    });
    const rOk = await callStudy(w, 'cite-to-steering', { projectKey: 'p', text: '有效引用正文', sourceId: 'mem:m_act', version: '现行' });
    expect(rOk.status).toBe(200);
    expect(postedBody).toContain('有效引用正文');
    expect(postedBody).toContain('mem:m_act');
    expect(postedBody).not.toContain('v现行');
    expect(postedBody).not.toContain('vv');
  });

  it('ORANGE-8：修订提案拒绝不存在目标与目录/文档 ID（不产悬空 supersedes 死提案）', async () => {
    const w = makeWorld();
    const spyPropose = vi.spyOn(w.engine, 'proposeEvolutionItem');
    const r1 = await callStudy(w, 'revision-proposal', { targetKind: 'memory', targetId: 'prop_12345', scopeId: 'role:knowledge', title: '改', body: '文' });
    expect(r1.status).toBe(404);
    expect((r1.error as { code: string }).code).toBe('PROPOSAL_TARGET_NOT_FOUND');
    expect(spyPropose).not.toHaveBeenCalled();

    // deprecated 记忆返回 409 PROPOSAL_TARGET_NOT_ACTIVE
    const now = new Date().toISOString();
    w.storage.memoryDb.prepare(
      "INSERT INTO mem_entries (entry_id, kind, title, body, scope_kind, scope_id, status, ai_visible, visibility, content_hash, created_by_kind, created_by_id, trace_id, created_at, updated_at) VALUES ('m_dep', 'lesson', '废', '文', 'role', 'role:x', 'deprecated', 0, 'scope', ?, 'human', 'owner', 'tr1', ?, ?)",
    ).run('d'.repeat(64), now, now);
    const r2 = await callStudy(w, 'revision-proposal', { targetKind: 'memory', targetId: 'mem:m_dep', scopeId: 'role:x', title: '改', body: '文' });
    expect(r2.status).toBe(409);
    expect(spyPropose).not.toHaveBeenCalled();
  });
});

describe('ORANGE-3 导入冲突门规范化与 fail-closed', () => {
  it('反斜杠路径 资料\\笔记.md 命中同名冲突 409 不覆盖；勾选覆盖后 201 成功；缺少索引时 503 拒绝', async () => {
    const w = makeWorld();
    const ing = w.engine.ingestVaultBatch({ sourceKind: 'markdown', actorId: 'owner', sourceLabel: '初始', files: [{ relPath: '资料/笔记.md', content: '原文', aiVisible: true }] });
    expect(ing.ok).toBe(true);
    const docId = ing.ok ? ing.data.docIds[0]! : '';

    const runIngestRoute = async (body: Record<string, unknown>, withMemoryDb = true) => {
      const sent: Array<{ status: number; ok: boolean; error: unknown }> = [];
      let domainRes: unknown = null;
      await tryHandleMemoryVaultRoutes({
        method: 'POST', subpath: '/vault/ingest', seg: ['vault', 'ingest'],
        deps: { engine: w.engine, ...(withMemoryDb ? { memoryDb: w.storage.memoryDb } : {}) },
        requireOwner: () => true,
        readJsonBodyOrReply: async () => ({ body }),
        actorFromBody: () => 'owner',
        panelAttribution: () => ({}),
        sendJson: (status: number, ok: boolean, _d: unknown, error: unknown) => { sent.push({ status, ok, error }); return true; },
        respondDomain: async (res: unknown, okStatus?: number) => {
          domainRes = res;
          const r = res as { ok?: boolean; code?: string; message?: string };
          if (r && r.ok === false) sent.push({ status: 400, ok: false, error: r });
          else sent.push({ status: okStatus ?? 201, ok: true, error: null });
          return undefined;
        },
      } as never);
      return { http: sent[0], domainRes };
    };

    const bad1 = await runIngestRoute({
      sourceKind: 'markdown', sourceLabel: '反斜杠绕过测试', strictConflictCheck: true, overwriteExisting: false,
      files: [{ relPath: '资料\\笔记.md', content: '恶意覆盖正文', aiVisible: true }],
    });
    expect(bad1.http?.status).toBe(409);
    expect(readFileSync(join(w.storage.getStorageLocations().vaultRoot, '资料/笔记.md'), 'utf8')).toContain('原文');
    expect(detail(w, docId).currentVersion).toBe(1);

    // 缺少 memoryDb 但真实 engine.listVaultDocs 回退可用 → 同样 409 拦截覆盖（回退分支不再是死代码）
    const bad2a = await runIngestRoute({
      sourceKind: 'markdown', sourceLabel: '回退冲突测试', strictConflictCheck: true,
      files: [{ relPath: '资料/笔记.md', content: '覆盖', aiVisible: true }],
    }, false);
    expect(bad2a.http?.status).toBe(409);
    expect(detail(w, docId).currentVersion).toBe(1);

    // memoryDb SQL 查询抛异常 → fail-closed 503 拒绝（绝不按 exists=false 继续覆盖）
    const sentErr: Array<{ status: number }> = [];
    await tryHandleMemoryVaultRoutes({
      method: 'POST', subpath: '/vault/ingest', seg: ['vault', 'ingest'],
      deps: { engine: w.engine, memoryDb: { prepare: () => { throw new Error('模拟索引读取失败'); } } },
      requireOwner: () => true,
      readJsonBodyOrReply: async () => ({ body: { sourceKind: 'markdown', sourceLabel: '异常测试', strictConflictCheck: true, files: [{ relPath: '资料/笔记.md', content: '覆盖', aiVisible: true }] } }),
      actorFromBody: () => 'owner', panelAttribution: () => ({}),
      sendJson: (status: number) => { sentErr.push({ status }); return true; },
      respondDomain: async () => { sentErr.push({ status: 201 }); },
    } as never);
    expect(sentErr[0]?.status).toBe(503);
    expect(detail(w, docId).currentVersion).toBe(1);

    // 勾选确认覆盖后真实 201 成功并生成 v2
    const okOver = await runIngestRoute({
      sourceKind: 'markdown', sourceLabel: '确认覆盖', strictConflictCheck: true, overwriteExisting: true,
      files: [{ relPath: '资料/笔记.md', content: '确认后的新正文', aiVisible: true }],
    });
    expect(okOver.http?.status).toBe(201);
    expect(detail(w, docId).currentVersion).toBe(2);
    expect(detail(w, docId).body).toContain('确认后的新正文');

    // N-ORANGE-3：回退分支必须携带 query 预筛与 limit=2000 调用 listVaultDocs，且超过 500 后的目标也不漏检
    const seenFilters: Array<{ query?: string; limit?: number } | undefined> = [];
    const spyList = vi.spyOn(w.engine, 'listVaultDocs').mockImplementation((filter?: { query?: string; limit?: number }) => {
      seenFilters.push(filter);
      return { ok: true, data: [{ relPath: '资料/笔记.md', presence: 'present' }] } as never;
    });
    const fbLate = await runIngestRoute({
      sourceKind: 'markdown', sourceLabel: '大库回退测试', strictConflictCheck: true,
      files: [{ relPath: '资料/笔记.md', content: '覆盖' }],
    }, false);
    spyList.mockRestore();
    expect(fbLate.http?.status).toBe(409);
    expect(seenFilters[0]?.query).toBe('资料/笔记.md');
    expect(seenFilters[0]?.limit).toBe(2000);
  });
});

describe('ORANGE-6 / ORANGE-9 / YELLOW-3 断链补写幂等与代码块保护', () => {
  it('默认目录取源文档目录；首次同步失败后重试成功不死循环（不重复报错 409 VAULT_DOC_EXISTS）', async () => {
    const w = makeWorld();
    const docId = createDoc(w, '笔记/源文档.md', '参见 [[旧目标]]\n');
    const r1 = await callStudy(w, 'relink', { docId, action: 'write-target', oldTarget: '旧目标', newTarget: '新补写页' });
    expect(r1.status).toBe(200);
    expect((r1.data as { relPath: string }).relPath).toBe('笔记/新补写页.md');
    expect(detail(w, docId).sourceContent).toContain('[[新补写页]]');

    // 模拟「目标已建好但上次源链接未同步」的续跑场景：手动把源链接改回旧目标，再重试（源已含新链接或需替换均可幂等完成）
    edit(w, docId, '参见 [[旧目标]]\n');
    const r2 = await callStudy(w, 'relink', { docId, action: 'write-target', oldTarget: '旧目标', newTarget: '新补写页' });
    expect(r2.status).toBe(200); // 不再死循环 VAULT_DOC_EXISTS
    expect((r2.data as { reusedExisting?: boolean }).reusedExisting).toBe(true);
    expect(detail(w, docId).sourceContent).toContain('[[新补写页]]');

    // 真正注入一次「源更新并发失败」：第一次 409 SOURCE_RELINK_AFTER_CREATE_FAILED，第二次重试 200 成功
    const doc2 = createDoc(w, '笔记/源二.md', '链接 [[老名]]\n');
    const spy = vi.spyOn(w.engine, 'updateVaultDocContent').mockImplementationOnce(() => ({ ok: false, code: 'VAULT_CONFLICT', message: '模拟并发冲突', effects: [] } as never));
    const f1 = await callStudy(w, 'relink', { docId: doc2, action: 'write-target', oldTarget: '老名', newTarget: '新名二' });
    expect(f1.status).toBe(409);
    expect((f1.error as { code: string }).code).toBe('SOURCE_RELINK_AFTER_CREATE_FAILED');
    spy.mockRestore();
    const f2 = await callStudy(w, 'relink', { docId: doc2, action: 'write-target', oldTarget: '老名', newTarget: '新名二' });
    expect(f2.status).toBe(200);
    expect(detail(w, doc2).sourceContent).toContain('[[新名二]]');
  });

  it('YELLOW-3：代码块与行内代码里的 [[...]] 示例不被误改也不计入替换数', () => {
    const src = '正文 [[旧]] 和 `[[旧]]` 示例\n```\n[[旧]]\n```\n尾行 [[旧|别名]] 和 [[旧二]]\n';
    const r = replaceVaultWikilinkTarget(src, '旧', '新');
    expect(r.count).toBe(2);
    expect(r.text).toContain('正文 [[新]] 和 `[[旧]]` 示例');
    expect(r.text).toContain('```\n[[旧]]\n```');
    expect(r.text).toContain('尾行 [[新|别名]] 和 [[旧二]]');
  });
});


describe('DeepSeek 对 46f32b0 盲审发现（N-RED-1 / N-ORANGE-1 / N-ORANGE-2 / N-YELLOW-1）根治回归', () => {
  it('N-RED-1：覆盖式 ingest 产生私密 v2 后恢复 v2 必须收紧为 AI 不可见', async () => {
    const w = makeWorld();
    const ing1 = w.engine.ingestVaultBatch({ sourceKind: 'markdown', actorId: 'owner', sourceLabel: '初建公开', files: [{ relPath: '导/覆盖.md', content: '公开 v1', aiVisible: true }] });
    expect(ing1.ok).toBe(true);
    const docId = ing1.ok ? ing1.data.docIds[0]! : '';
    // 覆盖 ingest：aiVisible=false 触发 MIN 把 v2 收紧为私密
    const ing2 = w.engine.ingestVaultBatch({ sourceKind: 'markdown', actorId: 'owner', sourceLabel: '覆盖私密', files: [{ relPath: '导/覆盖.md', content: 'v2 秘密', aiVisible: false }] });
    expect(ing2.ok).toBe(true);
    expect(detail(w, docId).aiVisible).toBe(false);
    edit(w, docId, 'v3 公开草稿');
    w.engine.setVaultDocAiVisible(docId, true, 'owner');
    expect(detail(w, docId).aiVisible).toBe(true);

    const lv = listVaultStudyVersions(worldDeps(w), docId);
    expect(lv.ok).toBe(true);
    if (lv.ok) {
      const v2 = lv.data.versions.find(x => x.version === 2)!;
      expect(v2.aiVisible).toBe(false);
      expect(v2.aiVisibleKnown).toBe(true);
    }
    const r = await callStudy(w, 'versions/restore', { docId, targetVersion: 2, baseSha256: detail(w, docId).contentSha256 });
    expect(r.status).toBe(200);
    expect((r.data as { aiVisible: boolean; visibilityTightened: boolean }).aiVisible).toBe(false);
    expect((r.data as { visibilityTightened: boolean }).visibilityTightened).toBe(true);
    expect(detail(w, docId).aiVisible).toBe(false);
  });

  it('N-ORANGE-1：旧库无 aiVisible 的 doc_edited 事件继承前一版本可见性，不误判为当前开放值', async () => {
    const w = makeWorld();
    const docId = createDoc(w, 'legacy/旧库.md', '私密 v1', false);
    expect(detail(w, docId).aiVisible).toBe(false);
    // 用 storage 直写版本绕过 engine 事件，再手工补一条「升级前格式」不含 aiVisible 的 doc_edited 哈希链事件
    const base = detail(w, docId).contentSha256;
    const st = w.storage.updateVaultDocContent({ docId, baseSha256: base, content: '私密 v2（旧格式事件）', mode: 'source', actorId: 'owner' });
    expect(st.ok).toBe(true);
    w.storage.appendEvent({
      type: 'vault.doc_edited',
      actor: { kind: 'human', id: 'owner' },
      subject: { kind: 'vault_doc', id: docId },
      payload: { relPath: 'legacy/旧库.md', version: 2, mode: 'source' },
      refs: [{ kind: 'vault_doc', id: docId }],
      traceId: 'trace-legacy-' + Date.now(),
    });
    // v3 正常编辑并开放可见
    edit(w, docId, 'v3 开放正文');
    w.engine.setVaultDocAiVisible(docId, true, 'owner');

    const lv = listVaultStudyVersions(worldDeps(w), docId);
    expect(lv.ok).toBe(true);
    if (lv.ok) {
      const v2 = lv.data.versions.find(x => x.version === 2)!;
      expect(v2.aiVisible).toBe(false);
      expect(v2.aiVisibleKnown).toBe(true);
      const v3 = lv.data.versions.find(x => x.version === 3)!;
      expect(v3.aiVisible).toBe(true);
    }
    const r = await callStudy(w, 'versions/restore', { docId, targetVersion: 2, baseSha256: detail(w, docId).contentSha256 });
    expect(r.status).toBe(200);
    expect((r.data as { aiVisible: boolean }).aiVisible).toBe(false);
    expect(detail(w, docId).aiVisible).toBe(false);
  });

  it('N-ORANGE-2：目标路径已有用户手写非空同名文档时返回 409 绝不静默改指源链接', async () => {
    const w = makeWorld();
    const srcId = createDoc(w, '笔记/源页.md', '请查看 [[新专题]] 与 [[新专题|别名]]\n');
    const userDocId = createDoc(w, '笔记/新专题.md', '# 新专题\n\n这是我手写的长篇重要笔记，绝不能被误当成空白补写页！\n');
    const beforeTargetSha = detail(w, userDocId).contentSha256;
    const r = await callStudy(w, 'relink', { docId: srcId, action: 'write-target', oldTarget: '新专题', newTarget: '新专题' });
    // oldTarget === newTarget 走纯补写分支（needSourceRelink=false）也必须 409
    expect(r.status).toBe(409);

    // 真正需要源链接同步的场景：源链接 [[旧叫法]] → [[新专题]]，目标已有手写非空文档
    const src2 = createDoc(w, '笔记/源页二.md', '请查看 [[旧叫法]]\n');
    const r2 = await callStudy(w, 'relink', { docId: src2, action: 'write-target', oldTarget: '旧叫法', newTarget: '新专题' });
    expect(r2.status).toBe(409);
    expect((r2.error as { code: string }).code).toBe('VAULT_DOC_EXISTS');
    expect(detail(w, src2).sourceContent).toContain('[[旧叫法]]');
    expect(detail(w, src2).sourceContent).not.toContain('[[新专题]]');
    expect(detail(w, userDocId).contentSha256).toBe(beforeTargetSha);
  });

  it('N-YELLOW-1：双反引号 code span、4 空格缩进代码块与不等长围栏内的 [[...]] 不被误改', () => {
    const src = [
      '正文 [[旧]]',
      '双反引号 ``[[旧]] 和 `code` `` 不改',
      '未配对单反引号 ` 这里是普通文本 [[旧]]',
      '    缩进代码 [[旧]] 不改',
      '\t制表符代码 [[旧]] 也不改',
      '````',
      '```',
      '内部围栏 [[旧]] 不改',
      '```',
      '````',
      '尾部 [[旧|保留别名]]',
    ].join('\n');
    const r = replaceVaultWikilinkTarget(src, '旧', '新');
    // 只有「正文 [[旧]]」和「未配对单反引号后的普通文本 [[旧]]」以及「尾部别名」共 3 处被替换
    expect(r.count).toBe(3);
    expect(r.text).toContain('正文 [[新]]');
    expect(r.text).toContain('双反引号 ``[[旧]] 和 `code` `` 不改');
    expect(r.text).toContain('未配对单反引号 ` 这里是普通文本 [[新]]');
    expect(r.text).toContain('    缩进代码 [[旧]] 不改');
    expect(r.text).toContain('内部围栏 [[旧]] 不改');
    expect(r.text).toContain('尾部 [[新|保留别名]]');
  });

  it('显式 supersedesEntryId 不存在或非 active 时拒绝，不产死提案', async () => {
    const w = makeWorld();
    const now = new Date().toISOString();
    w.storage.memoryDb.prepare(
      "INSERT INTO mem_entries (entry_id, kind, title, body, scope_kind, scope_id, status, ai_visible, visibility, content_hash, created_by_kind, created_by_id, trace_id, created_at, updated_at) VALUES ('m_target1', 'lesson', '目标', '文', 'role', 'role:x', 'active', 1, 'scope', ?, 'human', 'owner', 'trt1', ?, ?)",
    ).run('e'.repeat(64), now, now);
    const spy = vi.spyOn(w.engine, 'proposeEvolutionItem');
    const r1 = await callStudy(w, 'revision-proposal', { targetKind: 'memory', targetId: 'mem:m_target1', title: '改', body: '文', supersedesEntryId: 'mem_not_exist' });
    expect(r1.status).toBe(404);
    expect((r1.error as { code: string }).code).toBe('SUPERSEDES_TARGET_NOT_FOUND');
    expect(spy).not.toHaveBeenCalled();
  });

  it('服务端 YELLOW-1：客户端断连 AbortSignal 触发后 Scribe 模型流请求被中止而非继续空跑', async () => {
    let observedSignal: AbortSignal | null = null;
    const llm = {
      stream(request: Record<string, unknown>) {
        observedSignal = request.signal as AbortSignal;
        return (async function* () {
          for (let i = 0; i < 100; i += 1) {
            if (observedSignal?.aborted) return;
            await new Promise(r => setTimeout(r, 15));
            yield { type: 'text-delta', delta: '片段' };
          }
          yield { type: 'finish', reason: { kind: 'stop' } };
        })();
      },
    };
    const external = new AbortController();
    setTimeout(() => external.abort(), 50);
    const t0 = Date.now();
    const res = await generateVaultScribeDraft(
      {
        engine: w_dummy_engine(),
        llm: llm as never,
        agentDefaultModel: { currentSelection: () => ({ provider: 'test-provider', model: 'test-model' }) } as never,
      },
      { instruction: '测试取消', currentText: '正文' },
      external.signal,
    );
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(res.ok).toBe(false);
    expect(observedSignal?.aborted).toBe(true);
  });
});

function w_dummy_engine() {
  return {} as never;
}
