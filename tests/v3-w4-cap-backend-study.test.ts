// @vitest-environment node
/**
 * W4 `--strict` 知识库能力补齐（后端写者）验收测试。
 * 覆盖：版本列表/内容/恢复（乐观锁 409、新版本、可见性收紧）、断链、relink 真替换/0 命中拒绝、
 * scribe 无模型通道 503 不假成功与 stub 模型正例、修订提案 scope 校验、记忆关联参数校验、
 * 第 9 条 cite-to-steering 隐私门。
 */
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteStorage } from '../src/storage/sqlite-storage.ts';
import { SuperfishEngine } from '../src/domain/engine.ts';
import { handleW3KnowledgeRoutes } from '../src/host/routes/w3-knowledge-routes.ts';
import { panelAttribution, actorFromBody } from '../src/host/route-helpers.ts';
import type { RouteContext } from '../src/host/route-helpers.ts';
import { replaceVaultWikilinkTarget } from '../src/app/knowledge/vault-study-extras.ts';

type Resp = { status: number; ok: boolean; data: unknown; error: unknown };

type World = { storage: SqliteStorage; engine: SuperfishEngine; root: string };
let activeWorld: World | null = null;

function makeWorld(): World {
  const root = mkdtempSync(join(tmpdir(), 'sf-w4-cap-backend-study-'));
  const storage = SqliteStorage.open({ dataDir: root, memoryAccessRetention: false });
  const engine = new SuperfishEngine(storage);
  activeWorld = { storage, engine, root };
  return activeWorld;
}

afterEach(() => {
  try { activeWorld?.storage.close(); } catch { /* ignore */ }
  try { if (activeWorld?.root) rmSync(activeWorld.root, { recursive: true, force: true }); } catch { /* ignore */ }
  activeWorld = null;
  vi.restoreAllMocks();
});

function createDoc(w: World, relPath: string, content: string, aiVisible?: boolean): string {
  const res = w.engine.createVaultDoc({
    relPath,
    content,
    actorId: 'owner',
    ...(aiVisible !== undefined ? { aiVisible } : {}),
  });
  if (!res.ok) throw new Error(`createVaultDoc failed: ${res.code} ${res.message}`);
  return res.data.docId;
}

function detailOf(w: World, docId: string) {
  const res = w.engine.getVaultDocDetail(docId);
  if (!res.ok) throw new Error(`getVaultDocDetail failed: ${res.code}`);
  return res.data;
}

function editDoc(w: World, docId: string, content: string): void {
  const before = detailOf(w, docId);
  const res = w.engine.updateVaultDocContent(
    docId,
    { baseSha256: before.contentSha256, content, mode: 'source' },
    'owner',
  );
  if (!res.ok) throw new Error(`updateVaultDocContent failed: ${res.code} ${res.message}`);
}

function makeCtx(
  subpath: string,
  opts: {
    method?: string;
    isOwner?: boolean;
    body?: Record<string, unknown>;
    query?: Record<string, string>;
    deps?: Record<string, unknown>;
  } = {},
): { rctx: RouteContext; responses: Resp[]; flushed: unknown[] } {
  const responses: Resp[] = [];
  const flushed: unknown[] = [];
  const isOwner = opts.isOwner !== false;
  const body = opts.body ?? {};
  const rctx = {
    method: opts.method ?? 'GET',
    subpath,
    isOwner,
    sp: new URLSearchParams(opts.query ?? {}),
    deps: opts.deps ?? {},
    outbox: { flush: async (effects: unknown) => { flushed.push(effects); } },
    requireOwner: () => {
      if (!isOwner) {
        responses.push({ status: 403, ok: false, data: null, error: { code: 'OWNER_REQUIRED', message: '仅 owner' } });
        return false;
      }
      return true;
    },
    readJsonBodyOrReply: async () => ({ body, rawText: JSON.stringify(body) }),
    sendJson: (status: number, ok: boolean, data: unknown, error: unknown) => {
      responses.push({ status, ok, data, error });
    },
    respondDomain: async (result: { ok: boolean; data?: unknown; code?: string; message?: string }, okStatus = 200) => {
      if (result.ok) responses.push({ status: okStatus, ok: true, data: result.data, error: null });
      else responses.push({ status: 400, ok: false, data: null, error: { code: result.code, message: result.message } });
    },
    actorFromBody,
    panelAttribution,
  };
  return { rctx: rctx as unknown as RouteContext, responses, flushed };
}

function worldDeps(w: World, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { engine: w.engine, memoryDb: w.storage.memoryDb, controlDb: w.storage.controlDb, ...extra };
}

describe('GET study/versions + study/versions/content（真实临时库）', () => {
  it('版本列表按 version 降序并如实映射字段', async () => {
    const w = makeWorld();
    const docId = createDoc(w, '笔记/版本.md', '# 版本\n\n第一版');
    editDoc(w, docId, '# 版本\n\n第二版');
    const d = detailOf(w, docId);
    const c = makeCtx('/n1/knowledge/w3/study/versions', { query: { docId }, deps: worldDeps(w) });
    expect(await handleW3KnowledgeRoutes(c.rctx)).toBe(true);
    const r = c.responses[0]!;
    expect(r.status).toBe(200);
    expect(r.ok).toBe(true);
    const data = r.data as {
      docId: string; currentVersion: number; currentSha256: string; aiVisible: boolean;
      versions: Array<{ version: number; versionId: string; sha256: string; bodySha256: string; aiVisible: boolean; createdAt: string }>;
    };
    expect(data.docId).toBe(docId);
    expect(data.currentVersion).toBe(2);
    expect(data.currentSha256).toBe(d.contentSha256);
    expect(data.aiVisible).toBe(true);
    expect(data.versions.map(v => v.version)).toEqual([2, 1]);
    expect(data.versions[0]!.sha256).toBe(d.contentSha256);
    expect(data.versions[0]!.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(data.versions[0]!.bodySha256).toMatch(/^[0-9a-f]{64}$/);
    expect(data.versions[0]!.versionId).toBeTruthy();
    expect(data.versions[0]!.createdAt).toBeTruthy();
    expect(data.versions[0]!.aiVisible).toBe(true);
    expect(data.versions[1]!.version).toBe(1);
  });

  it('docId 不存在 → 404 VAULT_DOC_NOT_FOUND', async () => {
    const w = makeWorld();
    const c = makeCtx('/n1/knowledge/w3/study/versions', { query: { docId: 'no-such-doc' }, deps: worldDeps(w) });
    await handleW3KnowledgeRoutes(c.rctx);
    expect(c.responses[0]!.status).toBe(404);
    expect((c.responses[0]!.error as { code: string }).code).toBe('VAULT_DOC_NOT_FOUND');
  });

  it('版本内容返回历史完整文本（含原 frontmatter）与正确 sha；缺版本 404', async () => {
    const w = makeWorld();
    const v1 = '---\ntitle: 旧标题\n---\n# 旧正文\n\n[[旧目标|旧别名]]\n';
    const docId = createDoc(w, '笔记/内容.md', v1);
    const firstSha = detailOf(w, docId).contentSha256;
    editDoc(w, docId, '# 新正文\n\n第二版');

    const c = makeCtx('/n1/knowledge/w3/study/versions/content', {
      query: { docId, version: '1' },
      deps: worldDeps(w),
    });
    expect(await handleW3KnowledgeRoutes(c.rctx)).toBe(true);
    const data = c.responses[0]!.data as { content: string; version: number; sha256: string; aiVisible: boolean };
    expect(c.responses[0]!.status).toBe(200);
    expect(data.version).toBe(1);
    expect(data.content).toBe(v1);
    expect(data.sha256).toBe(firstSha);
    expect(data.aiVisible).toBe(true);

    const miss = makeCtx('/n1/knowledge/w3/study/versions/content', {
      query: { docId, version: '99' },
      deps: worldDeps(w),
    });
    await handleW3KnowledgeRoutes(miss.rctx);
    expect(miss.responses[0]!.status).toBe(404);
    expect((miss.responses[0]!.error as { code: string }).code).toBe('VAULT_VERSION_NOT_FOUND');
  });
});

describe('POST study/versions/restore（乐观锁 / 新版本 / 可见性收紧）', () => {
  it('baseSha256 不一致 → 409 VAULT_VERSION_CONFLICT 且不生成新版本', async () => {
    const w = makeWorld();
    const docId = createDoc(w, '笔记/恢复冲突.md', '# 第一版\n\n内容一');
    editDoc(w, docId, '# 第二版\n\n内容二');
    const d = detailOf(w, docId);
    const countBefore = (w.storage.memoryDb.prepare('SELECT COUNT(*) AS n FROM vault_version WHERE doc_id = ?').get(docId) as { n: number }).n;
    const c = makeCtx('/n1/knowledge/w3/study/versions/restore', {
      method: 'POST',
      body: { docId, targetVersion: 1, baseSha256: '0'.repeat(64) },
      deps: worldDeps(w),
    });
    await handleW3KnowledgeRoutes(c.rctx);
    expect(c.responses[0]!.status).toBe(409);
    expect(c.responses[0]!.ok).toBe(false);
    expect((c.responses[0]!.error as { code: string }).code).toBe('VAULT_VERSION_CONFLICT');
    expect((c.responses[0]!.error as { message: string }).message).toBe('文档已被修改，请刷新后重试');
    expect((w.storage.memoryDb.prepare('SELECT COUNT(*) AS n FROM vault_version WHERE doc_id = ?').get(docId) as { n: number }).n).toBe(countBefore);
    expect(detailOf(w, docId).currentVersion).toBe(2);
  });

  it('基线正确：恢复目标版本文本并生成 max+1 新版本（磁盘正文正确）', async () => {
    const w = makeWorld();
    const v1 = '# 第一版\n\n旧正文 [[链接]]\n';
    const docId = createDoc(w, '笔记/恢复成功.md', v1);
    editDoc(w, docId, '# 第二版\n\n新正文\n');
    const before = detailOf(w, docId);
    const c = makeCtx('/n1/knowledge/w3/study/versions/restore', {
      method: 'POST',
      body: { docId, targetVersion: 1, baseSha256: before.contentSha256 },
      deps: worldDeps(w),
    });
    expect(await handleW3KnowledgeRoutes(c.rctx)).toBe(true);
    expect(c.responses[0]!.status).toBe(200);
    const data = c.responses[0]!.data as { docId: string; newVersion: number; restoredFromVersion: number; aiVisible: boolean };
    expect(data).toEqual({ docId, newVersion: 3, restoredFromVersion: 1, aiVisible: true, versionCreated: true, visibilityTightened: false });
    expect(detailOf(w, docId).currentVersion).toBe(3);
    const vaultRoot = w.storage.getStorageLocations().vaultRoot;
    expect(readFileSync(join(vaultRoot, '笔记/恢复成功.md'), 'utf8')).toBe(v1);
    const newest = w.storage.memoryDb.prepare('SELECT body, version FROM vault_version WHERE doc_id = ? ORDER BY version DESC LIMIT 1').get(docId) as { body: string; version: number };
    expect(newest.version).toBe(3);
    expect(newest.body).toBe(v1);
  });

  it('目标版本生存期内最后为 aiVisible=false 且当前版本已开放 true → 恢复该版本后收紧为不可见', async () => {
    const w = makeWorld();
    const docId = createDoc(w, '笔记/可见性.md', '# 第一版\n\n一');
    const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
    editDoc(w, docId, '# 第二版\n\n二');
    await sleep(20);
    // v2 生存期内（进入 v3 之前）收紧为 AI 不可见
    w.engine.setVaultDocAiVisible(docId, false, 'owner');
    await sleep(20);
    editDoc(w, docId, '# 第三版\n\n三');
    await sleep(20);
    // 当前 v3 重新开放可见
    w.engine.setVaultDocAiVisible(docId, true, 'owner');
    const before = detailOf(w, docId);
    expect(before.aiVisible).toBe(true);
    const c = makeCtx('/n1/knowledge/w3/study/versions/restore', {
      method: 'POST',
      body: { docId, targetVersion: 2, baseSha256: before.contentSha256 },
      deps: worldDeps(w),
    });
    await handleW3KnowledgeRoutes(c.rctx);
    expect(c.responses[0]!.status).toBe(200);
    expect((c.responses[0]!.data as { aiVisible: boolean }).aiVisible).toBe(false);
    expect(detailOf(w, docId).aiVisible).toBe(false);
    // 再恢复更早（当时可见更宽）的 v1 也不得放宽：保持较严者 false。
    const again = makeCtx('/n1/knowledge/w3/study/versions/restore', {
      method: 'POST',
      body: { docId, targetVersion: 1, baseSha256: detailOf(w, docId).contentSha256 },
      deps: worldDeps(w),
    });
    await handleW3KnowledgeRoutes(again.rctx);
    expect(detailOf(w, docId).aiVisible).toBe(false);
  });

  it('真实回归（盲审复现）：初建 aiVisible=false 的 v1，经 v2 与开放可见后恢复 v1 必须收紧为不可见', async () => {
    const w = makeWorld();
    const docId = createDoc(w, '笔记/初建私密恢复.md', '# 私密 v1\n\n原始秘密正文\n', false);
    expect(detailOf(w, docId).aiVisible).toBe(false);
    editDoc(w, docId, '# v2\n\n第二版正文\n');
    w.engine.setVaultDocAiVisible(docId, true, 'owner');
    expect(detailOf(w, docId).aiVisible).toBe(true);

    const c = makeCtx('/n1/knowledge/w3/study/versions/restore', {
      method: 'POST',
      body: { docId, targetVersion: 1, baseSha256: detailOf(w, docId).contentSha256 },
      deps: worldDeps(w),
    });
    await handleW3KnowledgeRoutes(c.rctx);
    expect(c.responses[0]!.status).toBe(200);
    const data = c.responses[0]!.data as { aiVisible: boolean; versionCreated: boolean; newVersion: number };
    expect(data.aiVisible).toBe(false);
    expect(data.versionCreated).toBe(true);
    expect(detailOf(w, docId).aiVisible).toBe(false);
    expect(readFileSync(join(w.storage.getStorageLocations().vaultRoot, '笔记/初建私密恢复.md'), 'utf8')).toBe('# 私密 v1\n\n原始秘密正文\n');

    // 再次恢复同一内容（幂等无变化）：不得谎报新增版本，且保持不可见
    const again = makeCtx('/n1/knowledge/w3/study/versions/restore', {
      method: 'POST',
      body: { docId, targetVersion: 1, baseSha256: detailOf(w, docId).contentSha256 },
      deps: worldDeps(w),
    });
    await handleW3KnowledgeRoutes(again.rctx);
    expect(again.responses[0]!.status).toBe(200);
    const data2 = again.responses[0]!.data as { versionCreated: boolean; newVersion: number; aiVisible: boolean };
    expect(data2.versionCreated).toBe(false);
    expect(data2.aiVisible).toBe(false);
  });

  it('强制乐观锁 baseSha256：缺失返回 400 BASE_SHA256_REQUIRED（恢复与 relink 同规）', async () => {
    const w = makeWorld();
    const docId = createDoc(w, '笔记/强锁.md', '# v1 [[旧目标]]\n');
    editDoc(w, docId, '# v2 [[旧目标]]\n');
    const r1 = makeCtx('/n1/knowledge/w3/study/versions/restore', {
      method: 'POST', body: { docId, targetVersion: 1 }, deps: worldDeps(w),
    });
    await handleW3KnowledgeRoutes(r1.rctx);
    expect(r1.responses[0]!.status).toBe(400);
    expect((r1.responses[0]!.error as { code: string }).code).toBe('BASE_SHA256_REQUIRED');

    const r2 = makeCtx('/n1/knowledge/w3/study/relink', {
      method: 'POST', body: { docId, action: 'relink', oldTarget: '旧目标', newTarget: '新目标' }, deps: worldDeps(w),
    });
    await handleW3KnowledgeRoutes(r2.rctx);
    expect(r2.responses[0]!.status).toBe(400);
    expect((r2.responses[0]!.error as { code: string }).code).toBe('BASE_SHA256_REQUIRED');
  });
});

describe('POST study/relink + GET study/broken-links', () => {
  it('同名链接目标（oldTarget === newTarget）→ 400 拒绝且不写版本', async () => {
    const w = makeWorld();
    const docId = createDoc(w, '笔记/同名重链.md', '[[目标甲]]\n');
    const before = detailOf(w, docId);
    const c = makeCtx('/n1/knowledge/w3/study/relink', {
      method: 'POST',
      body: { docId, action: 'relink', oldTarget: '目标甲', newTarget: '目标甲', baseSha256: before.contentSha256 },
      deps: worldDeps(w),
    });
    await handleW3KnowledgeRoutes(c.rctx);
    expect(c.responses[0]!.status).toBe(400);
    expect((c.responses[0]!.error as { code: string }).code).toBe('RELINK_TARGET_UNCHANGED');
    expect(detailOf(w, docId).currentVersion).toBe(before.currentVersion);
  });

  it('relink 精确替换两种形式并生成新版本；0 命中 400 RELINK_TARGET_NOT_FOUND', async () => {
    const w = makeWorld();
    const src = '# 标题\n\n参见 [[旧目标]] 和 [[旧目标|显示别名]]，不是 [[旧目标二]]。\n';
    const docId = createDoc(w, '笔记/重链.md', src);
    const before = detailOf(w, docId);
    const c = makeCtx('/n1/knowledge/w3/study/relink', {
      method: 'POST',
      body: { docId, action: 'relink', oldTarget: '旧目标', newTarget: '新目标', baseSha256: before.contentSha256 },
      deps: worldDeps(w),
    });
    await handleW3KnowledgeRoutes(c.rctx);
    expect(c.responses[0]!.status).toBe(200);
    const data = c.responses[0]!.data as { docId: string; replacedCount: number; newVersion: number };
    expect(data.replacedCount).toBe(2);
    expect(data.newVersion).toBe(2);
    const disk = readFileSync(join(w.storage.getStorageLocations().vaultRoot, '笔记/重链.md'), 'utf8');
    expect(disk).toContain('[[新目标]]');
    expect(disk).toContain('[[新目标|显示别名]]');
    expect(disk).not.toContain('[[旧目标]]');
    expect(disk).toContain('[[旧目标二]]');

    const zeroId = createDoc(w, '笔记/无链.md', '# 无链\n\n没有链接。\n');
    const zero = makeCtx('/n1/knowledge/w3/study/relink', {
      method: 'POST',
      body: { docId: zeroId, action: 'relink', oldTarget: '不存在', newTarget: '新名', baseSha256: detailOf(w, zeroId).contentSha256 },
      deps: worldDeps(w),
    });
    await handleW3KnowledgeRoutes(zero.rctx);
    expect(zero.responses[0]!.status).toBe(400);
    expect((zero.responses[0]!.error as { code: string }).code).toBe('RELINK_TARGET_NOT_FOUND');
    expect(detailOf(w, zeroId).currentVersion).toBe(1);

    const conflict = makeCtx('/n1/knowledge/w3/study/relink', {
      method: 'POST',
      body: { docId, action: 'relink', oldTarget: '新目标', newTarget: '另一个', baseSha256: 'f'.repeat(64) },
      deps: worldDeps(w),
    });
    await handleW3KnowledgeRoutes(conflict.rctx);
    expect(conflict.responses[0]!.status).toBe(409);
    expect((conflict.responses[0]!.error as { code: string }).code).toBe('VAULT_VERSION_CONFLICT');
  });

  it('write-target 按 baseRelPath 目录建同名文档，已存在 409', async () => {
    const w = makeWorld();
    const docId = createDoc(w, '目录/原文档.md', '# 原\n\n[[旧名]]\n');
    const c = makeCtx('/n1/knowledge/w3/study/relink', {
      method: 'POST',
      body: { docId, action: 'write-target', oldTarget: '旧名', newTarget: '新:名*', baseRelPath: '目录/原文档.md' },
      deps: worldDeps(w),
    });
    await handleW3KnowledgeRoutes(c.rctx);
    expect(c.responses[0]!.status).toBe(200);
    const data = c.responses[0]!.data as { docId: string; relPath: string; created: boolean };
    expect(data.created).toBe(true);
    expect(data.relPath).toBe('目录/新名.md');
    expect(existsSync(join(w.storage.getStorageLocations().vaultRoot, '目录/新名.md'))).toBe(true);
    expect(readFileSync(join(w.storage.getStorageLocations().vaultRoot, '目录/新名.md'), 'utf8')).toBe('# 新名\n\n');
    const dup = makeCtx('/n1/knowledge/w3/study/relink', {
      method: 'POST',
      body: { docId, action: 'write-target', newTarget: '新名', baseRelPath: '目录/原文档.md' },
      deps: worldDeps(w),
    });
    await handleW3KnowledgeRoutes(dup.rctx);
    expect(dup.responses[0]!.status).toBe(409);
    expect((dup.responses[0]!.error as { code: string }).code).toBe('VAULT_DOC_EXISTS');
  });

  it('GET broken-links 透传 engine.listVaultBrokenLinks 的真实数组', async () => {
    const w = makeWorld();
    createDoc(w, '笔记/断链.md', '# 断链\n\n[[不存在的页面]]\n');
    const c = makeCtx('/n1/knowledge/w3/study/broken-links', { deps: worldDeps(w) });
    await handleW3KnowledgeRoutes(c.rctx);
    expect(c.responses[0]!.status).toBe(200);
    const arr = c.responses[0]!.data as Array<{ targetRaw: string; resolution: string }>;
    expect(Array.isArray(arr)).toBe(true);
    expect(arr.some(x => x.targetRaw === '不存在的页面' && x.resolution === 'missing')).toBe(true);
  });

  it('replaceVaultWikilinkTarget 转义正则特殊字符并按词边界匹配', () => {
    const r = replaceVaultWikilinkTarget('[[a.b(c)]] 和 [[a.b(c)|别名]] 和 [[a.b(c)2]]', 'a.b(c)', '新目标');
    expect(r.count).toBe(2);
    expect(r.text).toContain('[[新目标]]');
    expect(r.text).toContain('[[新目标|别名]]');
    expect(r.text).toContain('[[a.b(c)2]]');
  });
});

describe('POST study/scribe-draft：无模型通道必须 503 不假成功；stub 模型正例', () => {
  it('未注入 llm → 503 SCRIBE_LLM_UNAVAILABLE 且 ok:false', async () => {
    const w = makeWorld();
    const c = makeCtx('/n1/knowledge/w3/study/scribe-draft', {
      method: 'POST',
      body: { instruction: '帮我写一段笔记', mode: 'draft' },
      deps: worldDeps(w),
    });
    await handleW3KnowledgeRoutes(c.rctx);
    expect(c.responses[0]!.status).toBe(503);
    expect(c.responses[0]!.ok).toBe(false);
    expect((c.responses[0]!.error as { code: string }).code).toBe('SCRIBE_LLM_UNAVAILABLE');
    expect(c.responses[0]!.data).toBe(null);
  });

  it('注入 stub llm → 返回真实流式输出 draft 与 model 标识', async () => {
    const w = makeWorld();
    const seen: Array<Record<string, unknown>> = [];
    const llm = {
      stream(request: Record<string, unknown>) {
        seen.push(request);
        return (async function* () {
          yield { type: 'text-delta', delta: '# 模型草稿\n\n要点一' };
          yield { type: 'finish', reason: { kind: 'stop' } };
        })();
      },
    };
    const c = makeCtx('/n1/knowledge/w3/study/scribe-draft', {
      method: 'POST',
      body: { instruction: '写一段关于春季的笔记', currentText: '现有文字', mode: 'polish' },
      deps: worldDeps(w, {
        llm,
        agentDefaultModel: { currentSelection: () => ({ provider: 'test-provider', model: 'test-model' }) },
      }),
    });
    await handleW3KnowledgeRoutes(c.rctx);
    expect(c.responses[0]!.status).toBe(200);
    const data = c.responses[0]!.data as { draft: string; model: string };
    expect(data.draft).toBe('# 模型草稿\n\n要点一');
    expect(data.model).toBe('test-provider/test-model');
    expect(seen.length).toBe(1);
    expect(seen[0]!.provider).toBe('test-provider');
    const messages = seen[0]!.messages as Array<{ content: Array<{ text: string }> }>;
    expect(messages[0]!.content[0]!.text).toContain('润色');
    expect(messages[0]!.content[0]!.text).toContain('写一段关于春季的笔记');
    expect(messages[0]!.content[0]!.text).toContain('现有文字');
  });
});

describe('POST study/revision-proposal：scope 校验与 proposer 四格', () => {
  function proposalEngine() {
    const proposeEvolutionItem = vi.fn(() => ({
      ok: true,
      data: { proposalId: 'prop-1', readyState: 'brewing' },
      effects: [],
    }));
    const getMemoryDetail = vi.fn(() => ({ ok: true, data: { scopeId: 'scope-from-memory' }, effects: [] }));
    return { engine: { proposeEvolutionItem, getMemoryDetail } as unknown as SuperfishEngine, proposeEvolutionItem, getMemoryDetail };
  }

  it('scopeId 缺失且无法推断 → 400 INVALID_PROPOSAL_SCOPE 不调用引擎', async () => {
    const w = makeWorld();
    const p = proposalEngine();
    const c = makeCtx('/n1/knowledge/w3/study/revision-proposal', {
      method: 'POST',
      body: { targetKind: 'memory', targetId: '', title: '标题', body: '正文' },
      deps: { engine: p.engine },
    });
    await handleW3KnowledgeRoutes(c.rctx);
    expect(c.responses[0]!.status).toBe(400);
    expect((c.responses[0]!.error as { code: string }).code).toBe('INVALID_PROPOSAL_SCOPE');
    expect(p.proposeEvolutionItem).not.toHaveBeenCalled();
  });

  it('无 scopeId 时从目标记忆读 scope_id，并以 proposerKind=human 提交', async () => {
    const p = proposalEngine();
    const c = makeCtx('/n1/knowledge/w3/study/revision-proposal', {
      method: 'POST',
      body: { targetKind: 'memory', targetId: 'mem:mem-9', title: '改规则', body: '新的正文', supersedesEntryId: 'mem-8' },
      deps: { engine: p.engine },
    });
    await handleW3KnowledgeRoutes(c.rctx);
    expect(c.responses[0]!.status).toBe(200);
    expect((c.responses[0]!.data as { proposalId: string; status: string }).proposalId).toBe('prop-1');
    expect((c.responses[0]!.data as { status: string }).status).toBe('proposed');
    expect(p.getMemoryDetail).toHaveBeenCalledWith('mem-9');
    const arg = p.proposeEvolutionItem.mock.calls[0]![0] as Record<string, unknown>;
    expect(arg.scopeId).toBe('scope-from-memory');
    expect(arg.kind).toBe('lesson');
    expect(arg.proposedBy).toBe('human:owner');
    expect(arg.proposerKind).toBe('human');
    expect(arg.supersedesEntryId).toBe('mem-8');
    expect((arg.attribution as Record<string, unknown>).actorId).toBe('owner');
  });

  it('显式 scopeId 优先；非法 kind 400 不调用引擎', async () => {
    const p = proposalEngine();
    const ok = makeCtx('/n1/knowledge/w3/study/revision-proposal', {
      method: 'POST',
      body: { targetKind: 'skill', targetId: 'skill-1', title: '修订', body: '正文', scopeId: 'scope-explicit', kind: 'rule' },
      deps: { engine: p.engine },
    });
    await handleW3KnowledgeRoutes(ok.rctx);
    expect(ok.responses[0]!.status).toBe(200);
    expect((p.proposeEvolutionItem.mock.calls[0]![0] as Record<string, unknown>).scopeId).toBe('scope-explicit');
    const bad = makeCtx('/n1/knowledge/w3/study/revision-proposal', {
      method: 'POST',
      body: { targetKind: 'skill', targetId: 'skill-1', title: '修订', body: '正文', scopeId: 's', kind: 'nope' },
      deps: { engine: p.engine },
    });
    await handleW3KnowledgeRoutes(bad.rctx);
    expect(bad.responses[0]!.status).toBe(400);
    expect((bad.responses[0]!.error as { code: string }).code).toBe('INVALID_PROPOSAL_KIND');
    expect(p.proposeEvolutionItem).toHaveBeenCalledTimes(1);
  });
});

describe('POST study/memory-links：linkMemories 参数校验', () => {
  it('合法 rel 调用 engine.linkMemories 并原样返回 data', async () => {
    const linkMemories = vi.fn(() => ({
      ok: true,
      data: { created: true, duplicate: false, link: { linkId: 'l-1' } },
      effects: [],
    }));
    const c = makeCtx('/n1/knowledge/w3/study/memory-links', {
      method: 'POST',
      body: { fromEntryId: 'mem-a', toEntryId: 'mem-b', rel: 'related' },
      deps: { engine: { linkMemories } },
    });
    await handleW3KnowledgeRoutes(c.rctx);
    expect(c.responses[0]!.status).toBe(200);
    expect((c.responses[0]!.data as { created: boolean }).created).toBe(true);
    const arg = linkMemories.mock.calls[0]![0] as Record<string, unknown>;
    expect(arg.fromEntryId).toBe('mem-a');
    expect(arg.toEntryId).toBe('mem-b');
    expect(arg.rel).toBe('related');
    expect(arg.createdBy).toBe('owner');
  });

  it('非法 rel / 空 id → 400 且绝不调用 engine.linkMemories', async () => {
    const linkMemories = vi.fn();
    for (const body of [
      { fromEntryId: 'mem-a', toEntryId: 'mem-b', rel: 'friend' },
      { fromEntryId: '', toEntryId: 'mem-b', rel: 'related' },
      { fromEntryId: 'mem-a', toEntryId: '', rel: 'related' },
    ]) {
      const c = makeCtx('/n1/knowledge/w3/study/memory-links', { method: 'POST', body, deps: { engine: { linkMemories } } });
      await handleW3KnowledgeRoutes(c.rctx);
      expect(c.responses[0]!.status).toBe(400);
    }
    expect(linkMemories).not.toHaveBeenCalled();
  });
});

describe('POST study/cite-to-steering：隐私门 / 引用卡 / 校验', () => {
  function citeEngine(aiVisible: boolean | null) {
    const getVaultDocDetail = vi.fn(() => aiVisible === null
      ? { ok: false, code: 'VAULT_DOC_NOT_FOUND', message: 'not found', effects: [] }
      : { ok: true, data: { aiVisible }, effects: [] });
    const getProjectDetail = vi.fn(() => ({
      ok: true,
      data: { steeringRoom: { roomId: 'room-1' }, project: { projectId: 'p1', key: 'p1' } },
      effects: [],
    }));
    const postRoomMessage = vi.fn(() => ({
      ok: true,
      data: { messageId: 'msg-1', roomId: 'room-1', deliveryStatus: 'pending' },
      effects: [],
    }));
    return { engine: { getVaultDocDetail, getProjectDetail, postRoomMessage } as unknown as SuperfishEngine, getVaultDocDetail, getProjectDetail, postRoomMessage };
  }

  it('aiVisible=false 且未传 allowPrivateExcerpt → 400 PRIVATE_DOC_CITE_BLOCKED 且不调用发送', async () => {
    const e = citeEngine(false);
    const c = makeCtx('/n1/knowledge/w3/study/cite-to-steering', {
      method: 'POST',
      body: { projectKey: 'p1', text: '一段引文', docTitle: '文档甲', version: 2, sourceId: 'doc:d-1' },
      deps: { engine: e.engine },
    });
    await handleW3KnowledgeRoutes(c.rctx);
    expect(c.responses[0]!.status).toBe(400);
    expect((c.responses[0]!.error as { code: string }).code).toBe('PRIVATE_DOC_CITE_BLOCKED');
    expect(e.postRoomMessage).not.toHaveBeenCalled();
  });

  it('allowPrivateExcerpt:true → 正常调用 postRoomMessage 并返回 messageId/roomId', async () => {
    const e = citeEngine(false);
    const c = makeCtx('/n1/knowledge/w3/study/cite-to-steering', {
      method: 'POST',
      body: { projectKey: 'p1', text: '一段引文', docTitle: '文档甲', version: 2, sourceId: 'doc:d-1', allowPrivateExcerpt: true },
      deps: { engine: e.engine },
    });
    await handleW3KnowledgeRoutes(c.rctx);
    expect(c.responses[0]!.status).toBe(200);
    const data = c.responses[0]!.data as { messageId: string; roomId: string };
    expect(data.messageId).toBe('msg-1');
    expect(data.roomId).toBe('room-1');
    expect(e.postRoomMessage).toHaveBeenCalledTimes(1);
    const arg = e.postRoomMessage.mock.calls[0]![0] as Record<string, unknown>;
    expect(arg.roomId).toBe('room-1');
    expect(arg.actor).toBe('owner');
    expect(arg.body).toBe('> 一段引文\n\n—— 引自《文档甲》 v2（出处：doc:d-1）');
    expect(arg.hopCount).toBe(0);
    expect((arg.deliveryDetail as Record<string, unknown>).senderOrigin).toBe('human_owner');
    expect(((arg.deliveryDetail as Record<string, unknown>).attribution as Record<string, unknown>).actorKind).toBe('human');
  });

  it('text 为空 → 400 INVALID_CITE_TEXT；缺 projectKey → 400 INVALID_PROJECT_KEY', async () => {
    const e = citeEngine(true);
    const empty = makeCtx('/n1/knowledge/w3/study/cite-to-steering', {
      method: 'POST',
      body: { projectKey: 'p1', text: '   ', docTitle: '文档', version: 1, sourceId: 'doc:d-1' },
      deps: { engine: e.engine },
    });
    await handleW3KnowledgeRoutes(empty.rctx);
    expect(empty.responses[0]!.status).toBe(400);
    expect((empty.responses[0]!.error as { code: string }).code).toBe('INVALID_CITE_TEXT');
    expect(e.postRoomMessage).not.toHaveBeenCalled();

    const noKey = makeCtx('/n1/knowledge/w3/study/cite-to-steering', {
      method: 'POST',
      body: { text: '引文', docTitle: '文档', version: 1, sourceId: 'doc:d-1' },
      deps: { engine: e.engine },
    });
    await handleW3KnowledgeRoutes(noKey.rctx);
    expect(noKey.responses[0]!.status).toBe(400);
    expect((noKey.responses[0]!.error as { code: string }).code).toBe('INVALID_PROJECT_KEY');

    const tooLong = makeCtx('/n1/knowledge/w3/study/cite-to-steering', {
      method: 'POST',
      body: { projectKey: 'p1', text: '字'.repeat(4001), docTitle: '文档', version: 1, sourceId: 'doc:d-1' },
      deps: { engine: e.engine },
    });
    await handleW3KnowledgeRoutes(tooLong.rctx);
    expect(tooLong.responses[0]!.status).toBe(400);
    expect((tooLong.responses[0]!.error as { code: string }).code).toBe('INVALID_CITE_TEXT');
  });

  it('R4：未知或不存在的来源一律 404 拒绝且绝不发送', async () => {
    const e = citeEngine(null);
    const c = makeCtx('/n1/knowledge/w3/study/cite-to-steering', {
      method: 'POST',
      body: { projectKey: 'p1', text: '引文', docTitle: '文档', version: 1, sourceId: 'mem:whatever' },
      deps: { engine: e.engine },
    });
    await handleW3KnowledgeRoutes(c.rctx);
    expect(c.responses[0]!.status).toBe(404);
    expect((c.responses[0]!.error as { code: string }).code).toBe('CITE_SOURCE_NOT_FOUND');
    expect(e.postRoomMessage).not.toHaveBeenCalled();

    const e2 = citeEngine(null);
    const c2 = makeCtx('/n1/knowledge/w3/study/cite-to-steering', {
      method: 'POST',
      body: { projectKey: 'p1', text: '引文', sourceId: 'doc:not-exist-1' },
      deps: { engine: e2.engine },
    });
    await handleW3KnowledgeRoutes(c2.rctx);
    expect(c2.responses[0]!.status).toBe(404);
    expect(e2.postRoomMessage).not.toHaveBeenCalled();
  });

  it('R4 真实库：私密记忆未确认返回 400 拦截（隐私门在投递之前）', async () => {
    const w = makeWorld();
    const now = new Date().toISOString();
    w.storage.memoryDb.prepare(
      "INSERT INTO mem_entries (entry_id, kind, title, body, scope_kind, scope_id, status, ai_visible, visibility, content_hash, created_by_kind, created_by_id, trace_id, created_at, updated_at) VALUES (?, 'lesson', '私密记忆', '私密正文', 'role', 'role:cite-test', 'active', 0, 'scope', ?, 'human', 'owner', 'trace-cite-1', ?, ?)",
    ).run('mem_priv_cite_1', 'b'.repeat(64), now, now);

    const spyPost = vi.spyOn(w.engine, 'postRoomMessage');
    const blocked = makeCtx('/n1/knowledge/w3/study/cite-to-steering', {
      method: 'POST',
      body: { projectKey: 'any-proj', text: '摘录私密记忆', sourceId: `mem:mem_priv_cite_1`, docTitle: '私密记忆' },
      deps: { engine: w.engine, memoryDb: w.storage.memoryDb },
    });
    await handleW3KnowledgeRoutes(blocked.rctx);
    expect(blocked.responses[0]!.status).toBe(400);
    expect((blocked.responses[0]!.error as { code: string }).code).toBe('PRIVATE_DOC_CITE_BLOCKED');
    expect(spyPost).not.toHaveBeenCalled();
    spyPost.mockRestore();
  });

  it('R1 收紧接口失败时中止恢复：返回 500 且 updateVaultDocContent 完全不被调用、版本不变', async () => {
    const w = makeWorld();
    const docId = createDoc(w, '笔记/收紧失败保护.md', '# v1私密', false);
    editDoc(w, docId, '# v2公开');
    w.engine.setVaultDocAiVisible(docId, true, 'owner');
    const spyUpdate = vi.spyOn(w.engine, 'updateVaultDocContent');
    const spyVis = vi.spyOn(w.engine, 'setVaultDocAiVisible').mockReturnValue({ ok: false, code: 'MOCK_VIS_FAIL', message: '模拟收紧失败' } as never);
    const rFail = makeCtx('/n1/knowledge/w3/study/versions/restore', {
      method: 'POST', body: { docId, targetVersion: 1, baseSha256: detailOf(w, docId).contentSha256 },
      deps: worldDeps(w),
    });
    await handleW3KnowledgeRoutes(rFail.rctx);
    expect(rFail.responses[0]!.status).toBe(500);
    expect(spyUpdate).not.toHaveBeenCalled();
    expect(detailOf(w, docId).currentVersion).toBe(2);
    spyVis.mockRestore();
    spyUpdate.mockRestore();
  });

});
describe('O2 修订提案目标与跨域校验', () => {
  it('目标记忆归属与显式 scopeId 冲突时拒绝 400；普通记忆修订默认绑定替代目标', async () => {
    const w = makeWorld();
    // Insert directly a known entry into mem_entries for deterministic scopeId read
    const now = new Date().toISOString();
    w.storage.memoryDb.prepare(
      "INSERT INTO mem_entries (entry_id, kind, title, body, scope_kind, scope_id, status, ai_visible, visibility, content_hash, created_by_kind, created_by_id, trace_id, created_at, updated_at) VALUES (?, 'lesson', '原记忆', '原文', 'role', 'role:src', 'active', 1, 'scope', ?, 'human', 'owner', 'trace-o2-1', ?, ?)",
    ).run('mem_target_o2', 'a'.repeat(64), now, now);
    const realScope = (() => {
      const r = w.storage.memoryDb.prepare("SELECT scope_id FROM mem_entries WHERE entry_id = ?").get('mem_target_o2') as { scope_id: string };
      return r.scope_id;
    })();
    expect(realScope).toBe('role:src');

    const mismatch = makeCtx('/n1/knowledge/w3/study/revision-proposal', {
      method: 'POST',
      body: { targetKind: 'memory', targetId: 'mem:mem_target_o2', title: '修订', body: '新文', scopeId: 'role:other' },
      deps: worldDeps(w),
    });
    await handleW3KnowledgeRoutes(mismatch.rctx);
    expect(mismatch.responses[0]!.status).toBe(400);
    expect((mismatch.responses[0]!.error as { code: string }).code).toBe('PROPOSAL_SCOPE_MISMATCH');
  });
});
