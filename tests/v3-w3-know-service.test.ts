// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteStorage } from '../src/storage/sqlite-storage.ts';
import { SuperfishEngine } from '../src/domain/engine.ts';
import { N1KnowledgeService } from '../src/app/knowledge/n1-knowledge-service.ts';
import type { VersionedFileStore } from '../src/storage/versioned-file-store.ts';

let root = '';
let storage: SqliteStorage | undefined;
let engine: SuperfishEngine;
let service: N1KnowledgeService;

function makeWorld() {
  root = mkdtempSync(join(tmpdir(), 'sf-w3-know-'));
  storage = SqliteStorage.open({ dataDir: root, memoryAccessRetention: false });
  engine = new SuperfishEngine(storage);
  service = new N1KnowledgeService(engine, storage.controlDb);
  return { storage, engine, service };
}

afterEach(() => {
  try { storage?.close(); } catch { /* ignore */ }
  try { if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5 }); } catch { /* ignore */ }
  vi.restoreAllMocks();
});

describe('G3-Y4 提案与准入来源的两个跳数', () => {
  it('待审提案（proposal: 与 adm:）能按 mem_admissions 的 source_refs 查到原始来源，不再按正式记忆落空', async () => {
    makeWorld();
    const doc = await service.createKnowledgeDoc({ title: '原稿甲', relPath: '来源/原稿甲.md', bodyMarkdown: '原稿甲正文' });
    const { memoryId } = await service.excerptToMemory({ sourceId: doc.id, text: '原稿甲里的一句摘录' });
    const graphSpy = vi.spyOn(engine, 'resolveProvenance2Hop');
    const p = await service.getItemProvenance(`proposal:${memoryId}`);
    expect(p.body).toContain('原稿甲');
    expect(p.title).toContain('摘录');
    expect(graphSpy).toHaveBeenCalledWith('admission', memoryId);
    expect(graphSpy).not.toHaveBeenCalledWith('memory', memoryId);
    const adm = await service.getItemProvenance(`adm:${memoryId}`);
    expect(adm.body).toBe(p.body);
  });

  it('已拒绝提案仍按其留存来源可查', async () => {
    makeWorld();
    const doc = await service.createKnowledgeDoc({ title: '原稿乙', relPath: '来源/原稿乙.md', bodyMarkdown: '原稿乙正文' });
    const { memoryId } = await service.excerptToMemory({ sourceId: doc.id, text: '原稿乙里的一句摘录' });
    await service.reviewMemoryItem({ memoryId, action: 'reject' });
    const p = await service.getItemProvenance(`proposal:${memoryId}`);
    expect(p.body).toContain('原稿乙');
    expect(p.body).not.toContain('找不到');
  });

  it('采纳成正式记忆后从记忆 ID 反查出处正常，且与提案来源一致', async () => {
    makeWorld();
    const doc = await service.createKnowledgeDoc({ title: '原稿丙', relPath: '来源/原稿丙.md', bodyMarkdown: '原稿丙正文' });
    const { memoryId } = await service.excerptToMemory({ sourceId: doc.id, text: '原稿丙里的一句摘录' });
    const before = await service.getItemProvenance(`proposal:${memoryId}`);
    await service.reviewMemoryItem({ memoryId, action: 'approve' }, 'human:owner', { actorKind: 'human', attribution: { recordedBy: 'panel:http', delegationRef: 'human_gate:memory.write', onBehalfOf: 'human:owner' } });
    const row = storage!.memoryDb.prepare('SELECT published_entry_id AS id FROM mem_admissions WHERE proposal_id = ?').get(memoryId) as { id: string } | undefined;
    expect(row?.id).toBeTruthy();
    const after = await service.getItemProvenance(`mem:${row!.id}`);
    expect(after.body).toContain('原稿丙');
    expect(after.body).toContain('原稿丙里的一句摘录');
    expect(before.body).toContain('原稿丙里的一句摘录');
  });

  it('拒绝未知前缀，绝不回退成把 rawId 当正式记忆查询', async () => {
    makeWorld();
    const graphSpy = vi.spyOn(engine, 'resolveProvenance2Hop');
    await expect(service.getItemProvenance('bogus:no-such')).rejects.toMatchObject({ status: 404 });
    expect(graphSpy).not.toHaveBeenCalled();
  });
});

describe('G3-Y5 列表批量元数据与正文全文搜索', () => {
  it('只在正文出现的词也能被搜索命中（文档与记忆）', async () => {
    makeWorld();
    const doc = await service.createKnowledgeDoc({ title: '管线说明', relPath: '运维/管线说明.md', bodyMarkdown: '这一段只谈蓝鲸尾鳍的养护。' });
    expect(doc.title).not.toContain('蓝鲸尾鳍');
    expect((await service.listReaderItems({ query: '蓝鲸尾鳍' })).map(i => i.id)).toContain(doc.id);
    expect((await service.listReaderItems({ query: '蓝鲸尾鳍', category: 'vault' })).map(i => i.id)).toContain(doc.id);
    const mem = await service.createKnowledgeMemory({ title: '记忆条目', body: '这条里写着独门记忆体四个字', scopeKind: 'project', scopeId: 'p1' });
    expect((await service.listReaderItems({ query: '独门记忆体' })).map(i => i.id)).toContain(mem.id);
  });

  it('列表不再逐项调 getReaderItem/docItem/getVaultDocDetail 读全文、算哈希或读时建版', async () => {
    makeWorld();
    for (let i = 0; i < 20; i += 1) {
      await service.createKnowledgeDoc({ title: `批量${i}`, relPath: `批量/${i}.md`, bodyMarkdown: `批量正文 ${i}` });
    }
    const readerSpy = vi.spyOn(service, 'getReaderItem');
    const docItemSpy = vi.spyOn(service as unknown as { docItem: (id: string) => unknown }, 'docItem');
    const detailSpy = vi.spyOn(engine, 'getVaultDocDetail');
    const listed = await service.listReaderItems();
    expect(listed.length).toBeGreaterThan(20);
    expect(readerSpy).toHaveBeenCalledTimes(0);
    expect(docItemSpy).toHaveBeenCalledTimes(0);
    expect(detailSpy).toHaveBeenCalledTimes(0);
    // 短摘要截断，不是整篇正文；列表条目没有 editBodyMarkdown。
    const first = listed.find(i => i.id.startsWith('doc:') && i.title.startsWith('批量'))!;
    expect(first.bodyMarkdown.length).toBeLessThan(241);
    expect('editBodyMarkdown' in first).toBe(false);
  });

  it('列表不触发外部改动读时建版，只有打开详情才同步版本', async () => {
    makeWorld();
    const doc = await service.createKnowledgeDoc({ title: '磁盘改动', relPath: '运维/磁盘改动.md', bodyMarkdown: '原正文' });
    const docId = doc.id.slice(4);
    const disk = (storage as unknown as { m3: { vaultFiles: VersionedFileStore } }).m3.vaultFiles;
    disk.write('运维/磁盘改动.md', Buffer.from('外部改动后的新正文', 'utf8'));
    await service.listReaderItems({ query: '外部改动' });
    const row = storage!.memoryDb.prepare('SELECT current_version AS v FROM vault_doc WHERE doc_id = ?').get(docId) as { v: number };
    expect(Number(row.v)).toBe(1);
    const detail = await service.getReaderItem(doc.id);
    expect(detail.version).toBe(2);
    expect(detail.bodyMarkdown).toContain('外部改动后的新正文');
  });
});

describe('W3 知识查阅 · 重命名移动', () => {
  it('moveReaderDocument 改磁盘相对路径并保留版本号', async () => {
    makeWorld();
    const doc = await service.createKnowledgeDoc({ title: '移动样稿', relPath: '旧/移动样稿.md', bodyMarkdown: '移动前正文' });
    const moved = await service.moveReaderDocument(doc.id, '新/移动样稿.md');
    expect(moved.sourceFilePath).toBe('新/移动样稿.md');
    expect(moved.version).toBe(doc.version);
    expect((await service.getReaderItem(doc.id)).sourceFilePath).toBe('新/移动样稿.md');
    const list = await service.listReaderItems({ query: '移动样稿' });
    expect(list.find(i => i.id === doc.id)?.directory).toBe('新');
  });
});

describe('R-12 出处 items 结构化（向后兼容 title/body）', () => {
  it('保留 title/body，新增 items；清洗 frontmatter 与代码围栏、限长 220、剔除空摘录', async () => {
    makeWorld();
    const markdown = [
      '---',
      'tags: [试写, 长文]',
      'title: 头部不该出现',
      '---',
      '# 标题',
      '',
      '第一段可读正文。',
      '',
      '```ts',
      'const deep = { secret: true };',
      '```',
      '',
      '第二段保留文字。',
    ].join('\n');
    const doc = await service.createKnowledgeDoc({ title: '带围栏的原稿', relPath: '来源/带围栏的原稿.md', bodyMarkdown: markdown });
    const p = await service.getItemProvenance(doc.id);
    expect(p.title).toContain('带围栏的原稿');
    expect(typeof p.body).toBe('string');
    expect(Array.isArray(p.items)).toBe(true);
    expect(p.items.length).toBeGreaterThan(0);
    for (const item of p.items) {
      expect(item.rel.length).toBeGreaterThan(0);
      expect(item.relLabel.trim().length).toBeGreaterThan(0);
      expect(item.excerpt.trim().length).toBeGreaterThan(0);
      expect([...item.excerpt].length).toBeLessThanOrEqual(221);
      expect(item.excerpt).not.toContain('```');
      expect(item.excerpt).not.toContain('---');
      expect(item.excerpt).not.toContain('tags:');
    }
    const root = p.items.find(item => item.rel === 'root');
    expect(root?.relLabel).toBe('当前条目');
    expect(root?.excerpt).toContain('第一段可读正文');
    expect(root?.excerpt).toContain('第二段保留文字');
    expect(root?.excerpt).not.toContain('头部不该出现');
    expect(root?.excerpt).not.toContain('secret');
  });

  it('两跳来源进入 items：提案出处同时含 root 与来源条目', async () => {
    makeWorld();
    const doc = await service.createKnowledgeDoc({ title: '原稿戊', relPath: '来源/原稿戊.md', bodyMarkdown: '原稿戊正文' });
    const { memoryId } = await service.excerptToMemory({ sourceId: doc.id, text: '原稿戊里的一句摘录' });
    const p = await service.getItemProvenance(`proposal:${memoryId}`);
    expect(p.title).toContain('摘录');
    expect(p.items.some(item => item.rel === 'root')).toBe(true);
    expect(p.items.some(item => item.rel !== 'root' && (item.title.includes('原稿戊') || item.excerpt.includes('原稿戊')))).toBe(true);
  });
});
