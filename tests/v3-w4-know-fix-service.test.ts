// @vitest-environment node
/**
 * W4 知识存储安全修复 · 服务层复现用例（R3 / R4 / R5+O1 / O2 / O3）。
 * 先于修复编写：当前实现应在这些用例上变红。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteStorage } from '../src/storage/sqlite-storage.ts';
import { SuperfishEngine } from '../src/domain/engine.ts';
import { N1KnowledgeService } from '../src/app/knowledge/n1-knowledge-service.ts';

let root = '';
let storage: SqliteStorage | undefined;
let engine: SuperfishEngine;
let service: N1KnowledgeService;

function makeWorld(): void {
  root = mkdtempSync(join(tmpdir(), 'sf-w4-know-fix-service-'));
  storage = SqliteStorage.open({ dataDir: root, memoryAccessRetention: false });
  engine = new SuperfishEngine(storage);
  service = new N1KnowledgeService(engine, storage.controlDb);
}

function secretToken(): string {
  // 动态拼接，避免测试源码出现过长的凭据形态字面量。
  return ['sk', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4'].join('-');
}

afterEach(() => {
  try { storage?.close(); } catch { /* ignore */ }
  storage = undefined;
  try { if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5 }); } catch { /* ignore */ }
  vi.restoreAllMocks();
});

describe('R3 列表安全摘要：先全文去 YAML + 脱敏，再码点安全截断', () => {
  it('列表 bodyMarkdown 不含 YAML 头字段名，也不含原文凭据', async () => {
    makeWorld();
    const secret = secretToken();
    const content = `---\ntitle: 机密封面\nsecret: ${secret}\n---\n列表正文 ${secret} 结束`;
    const created = engine.createVaultDoc({ relPath: '机密/封面试.md', content, actorId: 'owner' });
    expect(created.ok).toBe(true);
    const docId = created.ok ? created.data.docId : '';
    const items = await service.listReaderItems({ side: 'knowledge' });
    const item = items.find((i) => i.id === `doc:${docId}`)!;
    expect(item).toBeTruthy();
    expect(item.bodyMarkdown).not.toContain('secret:');
    expect(item.bodyMarkdown).not.toContain('title: 机密封面');
    expect(item.bodyMarkdown).not.toContain(secret);
    expect(item.bodyMarkdown).toContain('列表正文');
  });

  it('凭据跨第 240 字符边界：先脱敏后截断，不泄露被截半的凭据前缀', async () => {
    makeWorld();
    const secret = secretToken();
    const head = '---\ntitle: 边界\n---\n';
    const padLen = Math.max(0, 240 - head.length - 5);
    const content = `${head}${'甲'.repeat(padLen)}${secret}尾`;
    expect(content.indexOf(secret)).toBeLessThan(240);
    expect(content.indexOf(secret) + secret.length).toBeGreaterThan(240);
    const created = engine.createVaultDoc({ relPath: '机密/边界.md', content, actorId: 'owner' });
    expect(created.ok).toBe(true);
    const docId = created.ok ? created.data.docId : '';
    const items = await service.listReaderItems({ side: 'knowledge' });
    const item = items.find((i) => i.id === `doc:${docId}`)!;
    expect(item.bodyMarkdown.length).toBeLessThan(241);
    expect(item.bodyMarkdown).not.toContain(secret);
    expect(item.bodyMarkdown).not.toContain(secret.slice(0, 12));
  });
});

describe('R4 冲突另存继承源文档 ai_visible（服务端按源文档权限）', () => {
  it('隐藏源文档另存副本：副本 ai_visible=0，AI 联邦检索 0 命中', async () => {
    makeWorld();
    const kw = 'hiddenkoalafixterm';
    const source = engine.createVaultDoc({ relPath: '私密/隐藏源.md', content: `隐藏源 ${kw}`, actorId: 'owner', aiVisible: false });
    expect(source.ok).toBe(true);
    const srcId = source.ok ? source.data.docId : '';
    const copy = await service.createKnowledgeDoc({ title: '隐藏源（冲突另存）', relPath: '私密/隐藏副本.md', bodyMarkdown: `副本 ${kw}`, sourceDocId: srcId } as never);
    const copyId = copy.id.replace(/^doc:/, '');
    const row = storage!.memoryDb.prepare('SELECT ai_visible FROM vault_doc WHERE doc_id = ?').get(copyId) as { ai_visible: number };
    expect(Number(row.ai_visible)).toBe(0);
    const res = storage!.searchFederated({ query: kw, caller: 'ai', includeCorpus: false });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.data.hits.some((h) => h.id === copyId)).toBe(false);
  });

  it('对照：aiVisible=true 源文档另存副本，AI 联邦检索能命中（正向证明）', async () => {
    makeWorld();
    const kw = 'visiblekoalafixterm';
    const source = engine.createVaultDoc({ relPath: '公开/可见源.md', content: `可见源 ${kw}`, actorId: 'owner', aiVisible: true });
    expect(source.ok).toBe(true);
    const srcId = source.ok ? source.data.docId : '';
    const copy = await service.createKnowledgeDoc({ title: '可见源（冲突另存）', relPath: '公开/可见副本.md', bodyMarkdown: `副本 ${kw}`, sourceDocId: srcId } as never);
    const copyId = copy.id.replace(/^doc:/, '');
    const row = storage!.memoryDb.prepare('SELECT ai_visible FROM vault_doc WHERE doc_id = ?').get(copyId) as { ai_visible: number };
    expect(Number(row.ai_visible)).toBe(1);
    const res = storage!.searchFederated({ query: kw, caller: 'ai', includeCorpus: false });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.data.hits.some((h) => h.id === copyId)).toBe(true);
  });

  it('显式 aiVisible:false 直接创建也保持隐藏；源文档不存在时不创建', async () => {
    makeWorld();
    const kw = 'explicitvisibleterm';
    const item = await service.createKnowledgeDoc({ title: '显式隐藏', relPath: '显式/隐藏.md', bodyMarkdown: `正文 ${kw}`, aiVisible: false } as never);
    const row = storage!.memoryDb.prepare('SELECT ai_visible FROM vault_doc WHERE doc_id = ?').get(item.id.replace(/^doc:/, '')) as { ai_visible: number };
    expect(Number(row.ai_visible)).toBe(0);
    await expect(service.createKnowledgeDoc({ title: 'x', relPath: '显式/x.md', bodyMarkdown: 'x', sourceDocId: 'no-such-doc' } as never))
      .rejects.toMatchObject({ status: 404 });
    expect(storage!.memoryDb.prepare("SELECT count(*) AS n FROM vault_doc WHERE rel_path = '显式/x.md'").get()).toMatchObject({ n: 0 });
  });
});

describe('R5 + O1 文档移动：引擎公开路径 + 四格审计 + 精确 409/404', () => {
  it('moveReaderDocument 走 engine.moveVaultDoc 并写出 vault.doc_moved 事件与四格审计', async () => {
    makeWorld();
    const doc = await service.createKnowledgeDoc({ title: '移动样稿', relPath: '旧/移动样稿.md', bodyMarkdown: '移动前正文' });
    const moved = await service.moveReaderDocument(doc.id, '新/移动样稿.md', 'human:owner', {
      actorKind: 'human',
      attribution: { recordedBy: 'panel:http', onBehalfOf: 'human:owner', delegationRef: 'human_gate:owner_panel' },
    });
    expect(moved.sourceFilePath).toBe('新/移动样稿.md');
    const audit = storage!.controlDb
      .prepare("SELECT action, actor_id, on_behalf_of, recorded_by, delegation_ref FROM sf_audit WHERE action = 'vault.doc.move' ORDER BY rowid DESC LIMIT 1")
      .get() as Record<string, unknown> | undefined;
    expect(audit).toBeTruthy();
    expect(audit?.actor_id).toBe('human:owner');
    expect(audit?.on_behalf_of).toBe('human:owner');
    expect(audit?.recorded_by).toBe('panel:http');
    expect(audit?.delegation_ref).toBe('human_gate:owner_panel');
    const ev = storage!.controlDb
      .prepare("SELECT payload FROM sf_events WHERE type = 'vault.doc_moved' ORDER BY seq DESC LIMIT 1")
      .get() as { payload: string } | undefined;
    expect(ev).toBeTruthy();
    const payload = JSON.parse(String(ev?.payload ?? '{}')) as Record<string, unknown>;
    expect(payload.fromRelPath).toBe('旧/移动样稿.md');
    expect(payload.relPath).toBe('新/移动样稿.md');
    expect(payload.version).toBe(doc.version);
  });

  it('expectedRelPath 基线不符 → 409 VAULT_MOVE_CONFLICT，不移动', async () => {
    makeWorld();
    const doc = await service.createKnowledgeDoc({ title: '冲突稿', relPath: '旧/冲突稿.md', bodyMarkdown: '冲突正文' });
    await expect(service.moveReaderDocument(doc.id, '新/冲突稿.md', 'human:owner', undefined, { expectedRelPath: '旧/错路.md' }))
      .rejects.toMatchObject({ code: 'VAULT_MOVE_CONFLICT', status: 409 });
    expect((await service.getReaderItem(doc.id)).sourceFilePath).toBe('旧/冲突稿.md');
  });

  it('baseVersion 不符 → 409；目标重名 → 409；不存在 → 404', async () => {
    makeWorld();
    const doc = await service.createKnowledgeDoc({ title: '基线稿', relPath: '旧/基线稿.md', bodyMarkdown: '基线正文' });
    await expect(service.moveReaderDocument(doc.id, '新/基线稿.md', 'human:owner', undefined, { baseVersion: 99 }))
      .rejects.toMatchObject({ code: 'VAULT_MOVE_CONFLICT', status: 409 });
    await service.createKnowledgeDoc({ title: '占位', relPath: '新/基线稿.md', bodyMarkdown: '占位' });
    await expect(service.moveReaderDocument(doc.id, '新/基线稿.md', 'human:owner'))
      .rejects.toMatchObject({ code: 'VAULT_DOC_EXISTS', status: 409 });
    await expect(service.moveReaderDocument('doc:no-such-doc', '新/x.md', 'human:owner'))
      .rejects.toMatchObject({ status: 404 });
  });

  it('DB 更新失败时补偿回原路径；补偿失败不吞错，返回 VAULT_MOVE_COMPENSATION_FAILED', async () => {
    makeWorld();
    const doc = await service.createKnowledgeDoc({ title: '补偿稿', relPath: '旧/补偿稿.md', bodyMarkdown: '补偿正文' });
    const m3 = (storage as unknown as { m3: { rebuildVaultLinksInTx: (root: string) => void; moveVaultFile: (a: string, b: string) => void } }).m3;
    const rebuildSpy = vi.spyOn(m3, 'rebuildVaultLinksInTx').mockImplementation(() => { throw new Error('boom'); });
    await expect(service.moveReaderDocument(doc.id, '新/补偿稿.md')).rejects.toMatchObject({ code: 'VAULT_MOVE_FAILED' });
    expect((await service.getReaderItem(doc.id)).sourceFilePath).toBe('旧/补偿稿.md');
    rebuildSpy.mockRestore();

    const realMove = m3.moveVaultFile.bind(m3);
    let calls = 0;
    const failMove = vi.spyOn(m3, 'moveVaultFile').mockImplementation((a: string, b: string) => {
      calls += 1;
      if (calls === 1) return realMove(a, b);
      throw new Error('补偿失败模拟');
    });
    const rebuildSpy2 = vi.spyOn(m3, 'rebuildVaultLinksInTx').mockImplementation(() => { throw new Error('boom2'); });
    await expect(service.moveReaderDocument(doc.id, '新/补偿稿.md')).rejects.toMatchObject({ code: 'VAULT_MOVE_COMPENSATION_FAILED' });
    failMove.mockRestore(); rebuildSpy2.mockRestore();
  });
});

describe('O2 列表/目录/计数口径与超 2000 篇', () => {
  it('side=memory 与无匹配标签时不得混入文档目录', async () => {
    makeWorld();
    await service.createKnowledgeDoc({ title: 'A文档', relPath: 'A/一.md', bodyMarkdown: '正文一' });
    await service.createKnowledgeMemory({ title: '一条记忆', body: '记忆正文', scopeKind: 'project', scopeId: 'p1' });
    const memOnly = await service.listReaderItems({ side: 'memory' });
    expect(memOnly.length).toBeGreaterThan(0);
    expect(memOnly.every((i) => i.side === 'memory')).toBe(true);
    expect(memOnly.some((i) => i.id.startsWith('folder:'))).toBe(false);
    const none = await service.listReaderItems({ tag: '绝对不存在的标签' });
    expect(none).toEqual([]);
  });

  it('嵌套目录 A / A-B 子树语义一致：点击 A 返回子树全部条目，树节点计数 = 列表条数', async () => {
    makeWorld();
    await service.createKnowledgeDoc({ title: '浅层', relPath: 'A/浅层.md', bodyMarkdown: '浅层正文' });
    await service.createKnowledgeDoc({ title: '深层', relPath: 'A/B/深层.md', bodyMarkdown: '深层正文' });
    const listA = await service.listReaderItems({ directory: 'A' });
    const docIds = listA.filter((i) => i.id.startsWith('doc:')).map((i) => i.id).sort();
    expect(docIds).toHaveLength(2);
    expect(listA.some((i) => i.sourceFilePath === 'A/B/深层.md')).toBe(true);
    const tree = await service.getKnowledgeTree({ category: 'vault' });
    const nodeA = tree.nodes.find((n) => n.path === 'A');
    expect(nodeA).toBeTruthy();
    expect(nodeA?.docCount).toBe(2);
  });

  it('INVALID_CATEGORY 参数校验错误原样抛出（不得被 catch 吞成 200）', async () => {
    makeWorld();
    await expect(service.listReaderItems({ category: 'bogus' as never })).rejects.toMatchObject({ code: 'INVALID_CATEGORY' });
    await expect(service.getKnowledgeTree({ category: 'bogus' as never })).rejects.toMatchObject({ code: 'INVALID_CATEGORY' });
  });

  it('第 2001 篇文档仍被识别为 knowledge 而非 memory（分批 IN 补详情）', async () => {
    makeWorld();
    const rootRow = storage!.memoryDb.prepare('SELECT root_fingerprint FROM vault_root LIMIT 1').get() as { root_fingerprint: string } | undefined;
    let rootFp = rootRow?.root_fingerprint;
    if (!rootFp) {
      await service.createKnowledgeDoc({ title: '种子', relPath: '种子.md', bodyMarkdown: '种子' });
      rootFp = (storage!.memoryDb.prepare('SELECT root_fingerprint FROM vault_root LIMIT 1').get() as { root_fingerprint: string }).root_fingerprint;
    }
    const insertDoc = storage!.memoryDb.prepare(
      `INSERT INTO vault_doc (doc_id, root_fingerprint, rel_path, title, current_version, presence, ai_visible, observed_sha256, observed_size, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, 'present', 1, ?, ?, ?, ?)`,
    );
    const insertVer = storage!.memoryDb.prepare(
      `INSERT INTO vault_version (version_id, doc_id, version, body, source_sha256, body_sha256, size_bytes, frontmatter_json, captured_at, captured_by)
       VALUES (?, ?, 1, ?, ?, ?, ?, '{}', ?, 'seed')`,
    );
    const now = '2026-12-27T00:00:00.000Z';
    storage!.memoryDb.exec('BEGIN IMMEDIATE');
    try {
      for (let i = 0; i < 2000; i += 1) {
        const id = `w4bulk${String(i).padStart(4, '0')}`;
        const body = `批量正文 ${i}`;
        const sha = 'a'.repeat(64);
        insertDoc.run(id, rootFp, `批量/${id}.md`, `批量${i}`, sha, Buffer.byteLength(body), now, now);
        insertVer.run(`v-${id}`, id, body, sha, sha, Buffer.byteLength(body), now);
      }
      const oldest = 'w4bulk-oldest';
      insertDoc.run(oldest, rootFp, '批量/最老.md', '最老一篇', 'b'.repeat(64), 10, '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z');
      insertVer.run('v-w4bulk-oldest', oldest, '最老正文', 'b'.repeat(64), 'b'.repeat(64), 10, now);
    } finally {
      storage!.memoryDb.exec('COMMIT');
    }
    const list = await service.listReaderItems({ side: 'knowledge' });
    const item = list.find((i) => i.id === 'doc:w4bulk-oldest');
    expect(item).toBeTruthy();
    expect(item?.side).toBe('knowledge');
    expect(item?.title).toBe('最老一篇');
    expect(item?.directory).toBe('批量');
  });

  it('树接口带 query 与列表同一命中集合（正文命中在树里也能找到）', async () => {
    makeWorld();
    const kw = 'bluewhalefixterm';
    await service.createKnowledgeDoc({ title: '正文命中', relPath: '搜/正文命中.md', bodyMarkdown: `前言 ${kw} 结尾` });
    const listed = await service.listReaderItems({ query: kw });
    const tree = await service.getKnowledgeTree({ query: kw });
    expect(listed.some((i) => i.id.startsWith('doc:'))).toBe(true);
    expect(tree.items.some((i) => i.id.startsWith('doc:'))).toBe(true);
    expect(tree.items.length).toBe(listed.filter((i) => !i.id.startsWith('folder:')).length);
  });
});

describe('O3 FTS 覆盖过滤与单字兜底', () => {
  it('长句查询：只重合「养护」一词的干扰项被覆盖率过滤剔除，目标词在 240 字之后仍能命中', async () => {
    makeWorld();
    const target = await service.createKnowledgeDoc({ title: '目标文档', relPath: 'o3/目标.md', bodyMarkdown: `${'甲'.repeat(300)}蓝鲸尾鳍养护` });
    const distractor = await service.createKnowledgeDoc({ title: '干扰文档', relPath: 'o3/干扰.md', bodyMarkdown: '这里只提到养护两个字。' });
    const got = await service.listReaderItems({ query: '蓝鲸尾鳍养护' });
    const ids = got.map((i) => i.id);
    expect(ids).toContain(target.id);
    expect(ids).not.toContain(distractor.id);
  });

  it('单字 CJK 查询：只出现在 240 字之后的「蓝鲸」可被 LIKE 兜底搜到，不含该字的文档搜不到', async () => {
    makeWorld();
    const target = await service.createKnowledgeDoc({ title: '单字目标', relPath: 'o3/单字.md', bodyMarkdown: `${'乙'.repeat(300)}蓝鲸` });
    const other = await service.createKnowledgeDoc({ title: '无关文档', relPath: 'o3/无关.md', bodyMarkdown: '这篇没有那个字。' });
    const got = await service.listReaderItems({ query: '鲸' });
    expect(got.map((i) => i.id)).toContain(target.id);
    expect(got.map((i) => i.id)).not.toContain(other.id);
  });
});
