// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { SqliteStorage } from '../src/storage/sqlite-storage.ts';
import { openSqlite, type SqlDatabase } from '../src/storage/sqlite-engine.ts';
import { CorpusV3Store, corpusSessionPage, searchCascadePage } from '../src/storage/corpus-v3-store.ts';
import { SuperfishEngine } from '../src/domain/engine.ts';
import { N1KnowledgeService } from '../src/app/knowledge/n1-knowledge-service.ts';
import { CorpusReads } from '../src/app/knowledge/corpus-reads.ts';
import { LibraryStore } from '../src/storage/library-store.ts';
import { LibraryService } from '../src/app/library-service.ts';
import { EffectsOutbox } from '../src/app/effects-outbox.ts';
import { createPanelRequestHandler } from '../src/host/panel-routes.ts';
import { createStageN1Clients } from '../src/client/stage-n1/api-client.ts';
import type { KnowledgeApiClient } from '../src/shared/stage-n1-contracts.ts';
import type { CorpusSegmentInput } from '../src/domain/corpus-v3.ts';

let root: string, storage: SqliteStorage, engine: SuperfishEngine, writer: SqlDatabase, server: http.Server;
let service: N1KnowledgeService, api: KnowledgeApiClient, url: string, cold: string, projectId: string, botId: string;
const ref = { host: 'dsh', sessionId: 'main' }, location = 'https://docs.local/art/cover';
const fake = ['sk', 'f'.repeat(42)].join('-');
const clock = '2026-05-15T11:00:00.000Z';
let first: number;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'sf-w2k-'));
  storage = SqliteStorage.open({ dataDir: root, memoryAccessRetention: false });
  engine = new SuperfishEngine(storage);
  const library = new LibraryService(new LibraryStore(storage.controlDb, storage.memoryDb), storage,
    { supported: () => false, seal: vi.fn(), open: vi.fn() });
  const project = storage.createProject({ name: '海报', type: 'mixed' });
  projectId = project.projectId;
  botId = storage.createBot({ name: '主笔' }, 'owner').botId;
  const { sessionUid } = storage.upsertSession({ ...ref, status: 'active', botId, projectId, title: '原话' });
  storage.assignProjectRole({ projectKey: projectId, botId, role: 'pm', sessionUid, sessionTitle: '原话', assignedBy: 'owner' });
  service = new N1KnowledgeService(engine, storage.controlDb, { corpusDb: storage.corpusDb, library });
  writer = openSqlite(storage.corpusV3.hotDbPath);
  const corpus = new CorpusV3Store({ db: writer, corpusRoot: storage.corpusV3.corpusRoot });
  function ingest(sessionId: string, host = 'dsh', count = 1, occurredAt = clock) {
    const segments: CorpusSegmentInput[] = Array.from({ length: count }, (_, i) => ({
      host, sessionId, loc: `line:${i}`, occurredAt, role: i === 2 ? 'tool' : i % 2 ? 'user' : 'assistant',
      recordKind: i === 2 ? 'tool_summary' : i === 4 ? 'reasoning' : 'dialogue', shadowed: i === 3,
      ...(i === 2 ? { toolName: 'layout', toolStatus: 'ok' } : {}),
      text: `鲸尾设计 第${i}段 ` + (i === 0 ? `${location} ${fake} <b>纯文本</b>` : i === 2 ? `\n工具详情 ${fake} ${location}/tool` : i === 5 ? '海'.repeat(12500) : '字幕'),
    }));
    const result = corpus.ingestBatch({ session: { host, sessionId, title: '讨论' + sessionId,
      ...(sessionId === 'main' ? { projectId, botId, sessionUid } : {}),
      ...(sessionId === 'child' ? { origin: 'subagent', delegationDepth: 1 } : {}) }, segments });
    expect(result.errors).toEqual([]); expect(result.inserted).toBe(count);
  }
  ingest('old', 'dsh', 2, '2020-01-01T00:00:00.000Z');
  const roll = corpus.rollColdVolume(undefined, { force: true, nowIso: clock });
  expect(roll.rolled).toBe(true); cold = roll.volume!.volumeId;
  ingest('main', 'dsh', 143); ingest('other', 'dsh', 90); ingest('child'); ingest('analyst');
  expect(corpus.markSessionAnalystMirror('dsh', 'analyst', true)).toBe(true);
  for (const host of ['workbuddy', 'dsh']) for (const id of ['one', 'two', 'three']) ingest(id, host);
  first = Number(writer.prepare("SELECT min(id) AS id FROM corpus_segment WHERE session_id='main'").get()!.id);
  storage.controlDb.prepare(`INSERT INTO sf_analysis_batches(batch_id,group_kind,stage,created_at,updated_at)
    VALUES ('t','corpus_triage',1,?,?)`).run(clock, clock);
  storage.controlDb.prepare(`INSERT INTO sf_corpus_triage(segment_id,batch_id,verdict,triaged_at,distilled_at)
    VALUES (?,'t','high_value',?,?)`).run(first, clock, clock);
  const handler = createPanelRequestHandler({ prefix: '/superfish/api', engine, ctx: {} as never, outbox: new EffectsOutbox(),
    controlDb: storage.controlDb, dataDir: root, library, allowUnauthenticatedLocalOwner: false });
  server = http.createServer((req, res) => { void handler(req, res, { id: 'test', principal: {
    kind: req.headers['x-guest'] ? 'guest' : 'owner', id: 'owner' } }); });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const addr = server.address(); if (!addr || typeof addr === 'string') throw Error('未能启动临时服务');
  const baseUrl = `http://127.0.0.1:${addr.port}/superfish/api`;
  url = baseUrl + '/n1/knowledge'; api = createStageN1Clients({ baseUrl }).knowledgeClient;
}, 30000);

afterAll(async () => {
  if (server) await new Promise<void>(done => server.close(() => done()));
  writer?.close(); storage?.close();
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

it('完整目录、来源、标签、断链和批次回滚', async () => {
  const result = engine.ingestVaultBatch({ sourceKind: 'feishu', sourceLabel: '周报', actorId: 'owner', actorKind: 'human',
    files: [{ relPath: '资料/设计/周报.md', content: '---\ntags: [构图]\n---\n# 周报\n[[未写的手册]]', aiVisible: false }] });
  if (!result.ok) throw Error(result.message);
  const { batchId, docIds } = result.data;
  const tree = await api.getKnowledgeTree({ category: 'feishu', query: '周报' });
  expect(tree.stats.feishu).toBe(1); expect(tree.items[0].aiVisible).toBe(false);
  expect(tree.nodes[0].children[0]).toMatchObject({ path: '资料/设计', docCount: 1, itemIds: [`doc:${docIds[0]}`] });
  expect((await api.getKnowledgeTree({ category: 'vault' })).stats.all).toBe(0);
  expect((await api.getKnowledgeTree({ tag: '构图' })).stats.all).toBe(1);
  expect(await api.listKnowledgeTags()).toContain('构图');
  expect(await api.checkKnowledgeBrokenLinks()).toContainEqual(expect.objectContaining({ docId: docIds[0], resolution: 'missing', lineNo: 5 }));
  expect((await api.backfillKnowledgeTags()).docsScanned).toBeGreaterThan(0);
  expect((await api.listKnowledgeBatches()).some(b => b.batchId === batchId)).toBe(true);
  expect((await api.rollbackKnowledgeBatch(batchId)).status).toBe('rolled_back');
  expect((await api.getKnowledgeTree({ category: 'feishu' })).stats.all).toBe(0);
});

it('编辑基线防止旧版本覆盖，回收站恢复后可确认永久删除', async () => {
  const doc = await api.createKnowledgeDoc({ title: '镜头', relPath: '稿件/一.md', bodyMarkdown: '初稿' });
  expect(doc.title).toBe('镜头'); expect(doc.mtimeMs).toBeGreaterThan(0); expect(doc.sha256).toHaveLength(64);
  const base = { version: doc.version, sha256: doc.sha256 };
  const next = await api.updateReaderDocument(doc.id, '新版', base);
  expect(next.version).toBe(doc.version! + 1); expect(next.sha256).not.toBe(base.sha256);
  await expect(service.updateReaderDocument(doc.id, '旧稿', { version: doc.version })).rejects.toMatchObject({ status: 409, code: 'VAULT_CONFLICT' });
  const fail = await fetch(`${url}/items/${encodeURIComponent(doc.id)}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bodyMarkdown: '旧稿', expectedBase: { sha256: doc.sha256 } }) });
  expect(fail.status).toBe(409); expect((await fail.json()).error.code).toBe('VAULT_CONFLICT');
  await api.setDocumentAiVisible(doc.id, false); expect((await api.getReaderItem(doc.id)).aiVisible).toBe(false);
  await api.trashReaderItem(doc.id);
  const restored = await api.restoreTrashedDoc((await api.listTrashDocs())[0].trashId);
  expect(restored.bodyMarkdown).toBe('新版'); await api.trashReaderItem(restored.id);
  const id = (await api.listTrashDocs())[0].trashId;
  expect((await fetch(`${url}/trash/${id}/purge`, { method: 'POST', body: '{}' })).status).toBe(400);
  await api.purgeTrashedDoc(id); expect(await api.listTrashDocs()).toHaveLength(0);
});

it('记忆按范围、状态、标签筛选，保护可见性并允许重建关系', async () => {
  const mem = await api.createKnowledgeMemory({ title: '构图准则', body: '鲸尾要清楚', tags: ['缩略图'], scopeKind: 'project', scopeId: projectId });
  const filter = { category: 'memory' as const, scopeKind: 'project', status: 'active', tag: '缩略图' };
  expect((await api.listReaderItems(filter)).map(i => i.id)).toContain(mem.id);
  expect((await api.getKnowledgeTree({ ...filter, scopeKind: 'bot' })).items).toHaveLength(0);
  expect((await api.getKnowledgeTree({ ...filter, status: 'archived' })).items).toHaveLength(0);
  await api.setDocumentAiVisible(mem.id, false); expect((await api.getReaderItem(mem.id)).aiVisible).toBe(false);
  expect((await api.rebuildGraphLinks()).entriesScanned).toBeGreaterThanOrEqual(0);
});

it('目录不受旧版八十条截断影响，伙伴职能按真实级别和草稿状态筛选', async () => {
  const imported = engine.ingestVaultBatch({ sourceKind: 'folder', sourceLabel: '分镜', actorId: 'owner', actorKind: 'human',
    files: Array.from({ length: 84 }, (_, i) => ({ relPath: `分镜/草稿/${i}.md`, content: `# 第${i}镜`, aiVisible: true })) });
  if (!imported.ok) throw Error(imported.message);
  const tree = await api.getKnowledgeTree({ category: 'vault' });
  expect(tree.items).toHaveLength(84); expect(tree.nodes[0].children[0].itemIds).toHaveLength(84);
  expect(tree.items[0]).not.toHaveProperty('bodyMarkdown');
  const fn = storage.createFunction({ name: '检查封面', slug: 'cover-check', summary: '检查对比度', status: 'draft', ownerBotId: botId }, 'owner');
  const functions = await api.getKnowledgeTree({ category: 'function', scopeKind: 'bot', status: 'draft', tag: fn.level });
  expect(functions.items).toContainEqual(expect.objectContaining({ id: `skill:${fn.functionId}`, scopeId: botId }));
  expect((await api.getReaderItem(`skill:${fn.functionId}`)).scopeId).toBe(botId);
});

it('只读会话列表跨宿主同时间翻页不丢失，筛选和卷状态来自真实数据', async () => {
  const ids = new Set<string>(); let cursor: string | null = null;
  do {
    const page = await service.listCorpusSessions({ limit: 3, cursor });
    expect(page.items.length).toBeLessThanOrEqual(3);
    for (const s of page.items) {
      expect(s.volumeId).toBe('hot'); expect(s).not.toHaveProperty('text');
      expect(['analyst','child','old']).not.toContain(s.sessionId);
      const key = `${s.host}:${s.sessionId}`; expect(ids.has(key)).toBe(false); ids.add(key);
    }
    cursor = page.nextCursor;
  } while (cursor);
  expect(ids.size).toBe(8);
  expect((await api.listCorpusSessions({ includeAnalyst: true, includeSubagents: true })).items).toHaveLength(10);
  expect((await api.listCorpusSessions({ includeCold: true })).items).toHaveLength(9);
  const f = await api.getCorpusFacets();
  expect(f.hosts).toContainEqual({ host: 'workbuddy', count: 3 });
  expect(f.volumes.map(v => v.volumeId)).toEqual(['hot', cold]);
  expect(f.projects).toContainEqual({ id: projectId, name: '海报' }); expect(f.bots).toContainEqual({ id: botId, name: '主笔' });
  for (const verdict of ['distilled','high_value'] as const) {
    expect((await api.listCorpusSessions({ projectId, host: 'dsh', botId, verdict, timeBucket: 'month:2026-05' })).items)
      .toMatchObject([{ sessionId: 'main', segmentCount: 143 }]);
  }
  expect((await api.listCorpusSessions({ verdict: 'undistilled' })).items).toHaveLength(7);
  expect((await api.listCorpusSessions({ from: '2027-01-01' })).items).toHaveLength(0);
});

it('搜索按会话翻页，跨越旧命中上限，预览不重复、不漏会话且只返回脱敏短文', async () => {
  const ids = new Set<number>(), groups = new Map<string, number>(); let cursor: string | null = null;
  do {
    const page = await api.searchCorpus({ q: '鲸尾', cursor, limit: 3 });
    expect(page.items).toHaveLength(groups.size === 6 ? 2 : 3);
    for (const group of page.items) {
      const key = `${group.host}:${group.sessionId}`;
      expect(groups.has(key)).toBe(false); groups.set(key, group.hitCount);
      expect(group.hits).toHaveLength(Math.min(group.hitCount, 3));
      expect(['analyst','child','old']).not.toContain(group.sessionId);
      for (const hit of group.hits) {
        expect(hit).not.toHaveProperty('text'); expect(hit.snippet.length).toBeLessThanOrEqual(240);
        expect(hit.snippet).not.toContain(fake); expect(hit.snippet).not.toContain('<b>');
        expect(ids.has(hit.segmentId)).toBe(false); ids.add(hit.segmentId);
      }
    }
    cursor = page.nextCursor;
  } while (cursor);
  expect(groups.size).toBe(8); expect(ids.size).toBe(12);
  expect(groups.get('dsh:main')).toBe(140); expect(groups.get('dsh:other')).toBe(87);
  expect([...groups.values()].reduce((n, count) => n + count, 0)).toBe(233);
  const extra = await api.searchCorpus({ q: '鲸尾', includeCold: true, to: '2021-01-01' });
  expect(extra.items[0].volumeId).toBe(cold);
  expect((await api.getCorpusTranscript({ host: 'dsh', sessionId: 'old', volumeId: cold })).segments).toHaveLength(2);
  const single = await api.searchCorpus({ q: '鲸尾', limit: 999, projectId });
  expect(single.items[0].hits).toHaveLength(3); expect(single.nextCursor).toBeNull();
});

it('正文定位、双向翻页、工具折叠、超长正文与脱敏', async () => {
  const last = await api.getCorpusTranscript(ref);
  expect(last.segments).toHaveLength(60); expect(last.hasMoreBefore).toBe(true); expect(last.hasMoreAfter).toBe(false);
  const prev = await api.getCorpusTranscript({ ...ref, before: last.segments[0].id });
  const again = await api.getCorpusTranscript({ ...ref, after: prev.segments.at(-1)!.id });
  expect(again.segments).toEqual(last.segments);
  const win = await api.getCorpusTranscript({ ...ref, anchorSegmentId: first + 20, limit: 11 });
  expect(win.segments[5].id).toBe(first + 20); expect(win.hasMoreAfter && win.hasMoreBefore).toBe(true);
  const top = await api.getCorpusTranscript({ ...ref, anchorSegmentId: first, limit: 5 });
  expect(top.segments.map(s => s.id)).toEqual([0, 1, 2, 5, 6].map(i => first + i));
  expect(top.segments[0].text).not.toContain(fake); expect(top.segments[3].truncated).toBe(true);
  expect(top.segments[3].text).toHaveLength(12000); expect((await api.getCorpusSegment({ segmentId: first + 5 })).text.length).toBeGreaterThan(12000);
  const tool = top.segments[2];
  expect(tool).toMatchObject({ id: first + 2, recordKind: 'tool_summary', collapsed: true, toolName: 'layout', toolStatus: 'ok' });
  expect(tool.text).not.toMatch(/工具详情|\n/);
  const expanded = await api.getCorpusSegment({ segmentId: tool.id });
  expect(expanded.text).toContain('工具详情'); expect(expanded.text).not.toContain(fake);
  const tools = await api.getCorpusTranscript({ ...ref, includeTools: true, anchorSegmentId: first + 2, limit: 5 });
  expect(tools.segments.map(s => s.id)).toEqual([0, 1, 2, 5, 6].map(i => first + i));
  expect(tools.segments[2].text).toBe(expanded.text);
  await expect(api.getCorpusSegment({ segmentId: first + 3 })).rejects.toThrow();
  await expect(api.getCorpusTranscript({ ...ref, sessionId: 'other', anchorSegmentId: first })).rejects.toThrow();
});

it('摘录附真实出处，资料入待审而非直接生效', async () => {
  const { memoryId } = await api.excerptCorpusToMemory({ segmentId: first, text: '鲸尾设计', title: '封面要求' });
  const proposal = engine.getEvolutionProposal(memoryId);
  expect(proposal).toMatchObject({ ok: true, data: { status: 'proposed', publishedEntryId: null } });
  if (proposal.ok) expect(proposal.data.body).toContain(`corpus:hot:${first}`);
  expect((await api.getKnowledgeTree({ category: 'memory', status: 'active' })).items.some(i => i.title === '封面要求')).toBe(false);
  await expect(api.excerptCorpusToMemory({ segmentId: first, text: '非原话' })).rejects.toThrow();
  await api.reviewMemoryItem({ memoryId, action: 'reject' });
  expect((await api.listReaderItems({ category: 'memory', status: 'rejected' }))[0].status).toBe('rejected');
  await expect(api.proposeCorpusResource({ segmentId: first, location: 'https://other.local' })).rejects.toThrow();
  const receipt = await api.proposeCorpusResource({ segmentId: first, title: '封面参照', location });
  expect(receipt.status).toBe('pending');
  expect(new LibraryStore(storage.controlDb, storage.memoryDb).get(receipt.id)?.item.state).toBe('pending');
  await expect(api.proposeCorpusResource({ segmentId: first, location })).rejects.toThrow();
});

it('只读列表与搜索 SQL 不扫描正文、不按行数跳页，使用排序与倒排索引', async () => {
  const sql: string[] = [];
  const plans: string[] = [];
  const db = { prepare(text: string) {
    sql.push(text);
    const explain = (...params: unknown[]) => {
      const plan = ro!.prepare(`EXPLAIN QUERY PLAN ${text}`).all(...params);
      plans.push(plan.map(r => r.detail).join(' ')); return [];
    };
    return { all: explain, iterate: explain };
  } } as unknown as SqlDatabase;
  let ro: SqlDatabase;
  const reads = new CorpusReads(engine, storage.controlDb, {});
  await reads.one('hot', conn => { ro = conn;
    expect(ro.prepare('PRAGMA query_only').get()?.query_only).toBe(1);
    corpusSessionPage(db, 'hot', {}, [clock, 'dsh', 'main', 'hot'], 41);
  });
  expect(plans[0]).toContain('ix_cses_last_event_at');
  expect(sql.join(' ')).not.toMatch(/select\s+\*|\.text\b|count\s*\(|\boffset\b/i);
  expect(sql[0]).toMatch(/last_event_at</); expect(sql[0]).toContain('LIMIT ?');
  await reads.one('hot', conn => { ro = conn; return searchCascadePage(db, 'hot', {}, '鲸尾', [100, 'hot'], 41); });
  expect(plans.at(-1)).toContain('VIRTUAL TABLE INDEX'); expect(plans.at(-1)).not.toContain('TEMP B-TREE');
  expect(sql.at(-1)).toMatch(/rowid < \?/); expect(sql.at(-1)).not.toMatch(/\.text\b/);
  expect(sql).toContain('SELECT id,loc,role,occurred_at,text FROM corpus_segment WHERE id=?');
  expect(sql.at(-1)).not.toMatch(/\boffset\b|select\s+\*/i);
});

it('拒绝非本人读取与更改；空查询、错误游标及无效锚点不能静默降级', async () => {
  for (const path of ['tree','trash','tags','batches','broken-links','corpus/facets','corpus/search','corpus/sessions','corpus/transcript','corpus/segment',
    'docs','memories','items/doc:one/visibility','trash/one/restore','trash/one/purge','batches/one/rollback','backfill-tags','rebuild-links','corpus/excerpt','corpus/resource']) {
    const method = /^(tree|trash$|tags|batches$|broken-links|corpus\/(facets|search|sessions|transcript|segment))$/.test(path) ? 'GET' : 'POST';
    expect((await fetch(`${url}/${path}`, { method, headers: { 'x-guest': '1' } })).status, path).toBe(403);
  }
  for (const path of ['search?q=%20','sessions?cursor=wrong','sessions?limit=-1','sessions?timeBucket=month:2024-13',
    'transcript?host=dsh&sessionId=main&before=3&after=4']) expect((await fetch(`${url}/corpus/${path}`)).status, path).toBe(400);
});

it('缺基线、基线类型不对均 400，正确基线成功，旧基线 409', async () => {
  const doc = await api.createKnowledgeDoc({ title: '基线校验', relPath: '稿件/基线.md', bodyMarkdown: '原稿正文' });
  const original = (await api.getReaderItem(doc.id)).bodyMarkdown;
  await expect(service.updateReaderDocument(doc.id, '无基线正文', undefined as unknown as Parameters<typeof service.updateReaderDocument>[2]))
    .rejects.toMatchObject({ status: 400, code: 'INVALID_BASE' });
  expect((await api.getReaderItem(doc.id)).bodyMarkdown).toBe(original);
  const put = (body: Record<string, unknown>) => fetch(`${url}/items/${encodeURIComponent(doc.id)}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const missing = await put({ bodyMarkdown: '无基线正文' });
  expect(missing.status).toBe(400); expect((await missing.json()).error.code).toBe('INVALID_BASE');
  const wrongType = await put({ bodyMarkdown: '字符串版本', expectedBase: { version: '1' } });
  expect(wrongType.status).toBe(400); expect((await wrongType.json()).error.code).toBe('INVALID_BASE');
  await expect(service.updateReaderDocument(doc.id, '字符串版本', { version: '1' } as unknown as Parameters<typeof service.updateReaderDocument>[2]))
    .rejects.toMatchObject({ status: 400, code: 'INVALID_BASE' });
  await expect(service.updateReaderDocument(doc.id, '数组基线', [] as unknown as Parameters<typeof service.updateReaderDocument>[2]))
    .rejects.toMatchObject({ status: 400, code: 'INVALID_BASE' });
  expect((await api.getReaderItem(doc.id)).bodyMarkdown).toBe(original);
  const ok = await api.updateReaderDocument(doc.id, '新版正文', { version: doc.version, sha256: doc.sha256 });
  expect(ok.bodyMarkdown).toBe('新版正文'); expect(ok.version).toBe((doc.version ?? 0) + 1);
  await expect(service.updateReaderDocument(doc.id, '旧基线重试', { version: doc.version, sha256: doc.sha256 }))
    .rejects.toMatchObject({ status: 409, code: 'VAULT_CONFLICT' });
  expect((await api.getReaderItem(doc.id)).bodyMarkdown).toBe('新版正文');
});

it('rebuildGraphLinks 真实重建记忆关联；文档双链由写事务自动刷新', async () => {
  expect(typeof service.rebuildGraphLinks).toBe('function');
  expect('rebuildKnowledgeLinks' in service).toBe(false);
  const spy = vi.spyOn(engine, 'buildMemoryLinksBatch');
  const result = await api.rebuildGraphLinks();
  expect(typeof result.entriesScanned).toBe('number'); expect(typeof result.createdTotal).toBe('number');
  expect(spy).toHaveBeenCalledTimes(1); spy.mockRestore();
  const source = await api.createKnowledgeDoc({ title: '双链源文', relPath: '双链/源文.md', bodyMarkdown: '参见 [[未建目标]] 的说明。' });
  const sourceId = source.id.replace(/^doc:/, '');
  expect((await api.checkKnowledgeBrokenLinks()).filter(link => link.docId === sourceId && link.targetRaw === '未建目标'))
    .toMatchObject([{ resolution: 'missing' }]);
  const target = await api.createKnowledgeDoc({ title: '未建目标', relPath: '双链/未建目标.md', bodyMarkdown: '目标正文' });
  expect(target.id).toBeTruthy();
  expect((await api.checkKnowledgeBrokenLinks()).filter(link => link.docId === sourceId && link.targetRaw === '未建目标')).toHaveLength(0);
});

it('projectId 筛选兼容旧版 ses.project（project_id 为空）', async () => {
  const alias = '旧项目别名';
  const corpus = new CorpusV3Store({ db: writer, corpusRoot: storage.corpusV3.corpusRoot });
  const result = corpus.ingestBatch({ session: { host: 'dsh', sessionId: 'legacy-project', title: '旧项目会话', project: alias },
    segments: [{ host: 'dsh', sessionId: 'legacy-project', loc: 'line:0', occurredAt: clock, role: 'user', recordKind: 'dialogue', text: '鲸尾旧项目遗留段落' }] });
  expect(result.errors).toEqual([]);
  const row = writer.prepare("SELECT project,project_id FROM corpus_session WHERE host='dsh' AND session_id='legacy-project'").get();
  expect(row).toMatchObject({ project: alias, project_id: null });
  expect((await service.listCorpusSessions({ projectId: alias })).items.map(s => s.sessionId)).toEqual(['legacy-project']);
  const found = await service.searchCorpus({ projectId: alias, q: '鲸尾' });
  expect(found.items.map(g => g.sessionId)).toEqual(['legacy-project']);
  expect(found.items[0]?.hitCount).toBe(1);
});

it('语料筛选项缓存最多 1 秒', async () => {
  const real = Date.now();
  const spy = vi.spyOn(Date, 'now').mockReturnValue(real + 60_000);
  try {
    const first = await service.getCorpusFacets();
    expect(await service.getCorpusFacets()).toBe(first);
    spy.mockReturnValue(real + 60_999);
    expect(await service.getCorpusFacets()).toBe(first);
    spy.mockReturnValue(real + 61_001);
    expect(await service.getCorpusFacets()).not.toBe(first);
  } finally { spy.mockRestore(); }
});
