// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import KnowledgePage from '../src/client/stage-n1/knowledge/index.tsx';
import { Corpus } from '../src/client/stage-n1/knowledge/Corpus.tsx';
import { CorpusReader } from '../src/client/stage-n1/knowledge/CorpusReader.tsx';
import { VaultGovernance } from '../src/client/stage-n1/knowledge/VaultGovernance.tsx';
import { Reader } from '../src/client/stage-n1/knowledge/Reader.tsx';

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const EMPTY_GRAPH = { nodes: [], edges: [], knowledgeCount: { docs: 0, links: 0 }, memoryCount: { memories: 0, skills: 0 } };
const EMPTY_TREE = {
  nodes: [], items: [], stats: { all: 0, vault: 0, feishu: 0, memory: 0, function: 0 },
  tags: [], scopeKinds: [], statuses: [],
};
const EMPTY_FACETS = { projects: [], hosts: [], bots: [], volumes: [], warnings: [] };
const corpusSessionOf = (id: string, title: string) => ({
  host: 'dsh', sessionId: id, volumeId: 'v1', sessionUid: null, title, workspace: '', projectId: 'p1',
  botId: null, botName: null, lastEventAt: null, segmentCount: 1,
});

function baseClient(overrides: Record<string, unknown> = {}) {
  const client: Record<string, any> = {
    getKnowledgeGraph: vi.fn(async () => EMPTY_GRAPH),
    getKnowledgeTree: vi.fn(async () => EMPTY_TREE),
    listReaderItems: vi.fn(async () => []),
    getReaderItem: vi.fn(async () => { throw new Error('no-item'); }),
    getCorpusFacets: vi.fn(async () => EMPTY_FACETS),
    listCorpusSessions: vi.fn(async () => ({ items: [], nextCursor: null, warnings: [] })),
    searchCorpus: vi.fn(async () => ({ items: [], nextCursor: null, warnings: [] })),
    getCorpusTranscript: vi.fn(async () => { throw new Error('no-transcript'); }),
    getCorpusSegment: vi.fn(async () => { throw new Error('no-segment'); }),
    excerptCorpusToMemory: vi.fn(async () => ({ memoryId: 'm1', status: 'pending' })),
    proposeCorpusResource: vi.fn(async () => ({ id: 'r1', status: 'pending' })),
    listTrashDocs: vi.fn(async () => []),
    restoreTrashedDoc: vi.fn(async () => ({})),
    purgeTrashedDoc: vi.fn(async () => undefined),
    checkKnowledgeBrokenLinks: vi.fn(async () => []),
    listKnowledgeBatches: vi.fn(async () => []),
    rollbackKnowledgeBatch: vi.fn(async () => ({})),
    rebuildGraphLinks: vi.fn(async () => ({ entriesScanned: 12, createdTotal: 3 })),
    backfillKnowledgeTags: vi.fn(async () => ({ docsScanned: 5, tagsInserted: 2 })),
    setDocumentAiVisible: vi.fn(async () => undefined),
    reviewMemoryItem: vi.fn(async () => undefined),
  };
  Object.assign(client, overrides);
  return client;
}

describe('三平级视图与语料默认筛选', () => {
  it('三个平级按钮存在可切换；语料首请默认未开三项开关，勾选冷卷后重拉 facets', async () => {
    const client = baseClient();
    render(<KnowledgePage client={client as never} openSession={vi.fn()} />);
    await waitFor(() => expect(client.getKnowledgeGraph).toHaveBeenCalled());
    for (const name of ['双图谱', '查阅', '语料']) expect(screen.getByRole('button', { name })).toBeTruthy();
    expect(screen.getByRole('button', { name: '双图谱' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: '语料' }));
    await waitFor(() => expect(client.listCorpusSessions).toHaveBeenCalled());
    expect(screen.getByRole('button', { name: '语料' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByRole('searchbox', { name: '搜索文档、记忆与职能' })).toBeNull();
    expect(screen.getByRole('searchbox', { name: '搜索语料原话' })).toBeTruthy();
    const first = client.listCorpusSessions.mock.calls[0][0];
    expect(first.limit).toBe(30);
    expect(Boolean(first.includeAnalyst)).toBe(false);
    expect(Boolean(first.includeSubagents)).toBe(false);
    expect(Boolean(first.includeCold)).toBe(false);
    expect(client.getCorpusFacets).toHaveBeenCalledWith({ includeAnalyst: false, includeSubagents: false, includeCold: false });
    fireEvent.click(screen.getByLabelText('包含冷归档卷（按需加载较慢）'));
    await waitFor(() => expect(client.getCorpusFacets).toHaveBeenLastCalledWith(expect.objectContaining({ includeCold: true })));
    await waitFor(() => expect(client.listCorpusSessions.mock.calls.at(-1)[0].includeCold).toBe(true));
    expect(client.getCorpusFacets.mock.calls.length).toBeGreaterThanOrEqual(2);
    fireEvent.click(screen.getByRole('button', { name: '双图谱' }));
    expect(screen.getByRole('button', { name: '双图谱' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('双图谱层级按前 N 层累积：2层含1层与2层，不含3层', async () => {
    const node = (i: number, layer: 1 | 2 | 3) => ({
      id: `n${i}`, side: 'knowledge', kind: 'doc', title: `第${layer}层文档${i}`, subtitle: '',
      preview: 'p', layer, clusterKey: 'c', pendingCheck: false, tags: [], readerRef: `doc:${i}`,
    });
    const client = baseClient({
      getKnowledgeGraph: vi.fn(async () => ({
        nodes: [node(1, 1), node(2, 2), node(3, 3)], edges: [],
        knowledgeCount: { docs: 3, links: 0 }, memoryCount: { memories: 0, skills: 0 },
      })),
    });
    render(<KnowledgePage client={client as never} openSession={vi.fn()} />);
    await screen.findByRole('button', { name: '文档 · 第1层文档1' });
    const counts = () => [1, 2, 3].map(n => document.querySelectorAll(`[data-graph-node="1"][data-layer="${n}"]`).length);
    expect(counts()).toEqual([1, 1, 1]);
    const lens = screen.getByRole('group', { name: '知识图谱层数' });
    fireEvent.click(within(lens).getByRole('button', { name: '2层' }));
    expect(counts()).toEqual([1, 1, 0]);
    fireEvent.click(within(lens).getByRole('button', { name: '1层' }));
    expect(counts()).toEqual([1, 0, 0]);
    fireEvent.click(within(lens).getByRole('button', { name: '全景' }));
    expect(counts()).toEqual([1, 1, 1]);
  });
});

const DOC_BASE = {
  side: 'knowledge' as const, category: '笔记', versionLabel: 'v1', bodyMarkdown: '# doc', relatedIds: [], relatedTitles: [],
  tags: [], sourceFilePath: null, sourceSessionId: null, sourceSessionTitle: null, provenanceText: null,
  updatedAt: '2026-12-20', canEdit: true, version: 1, sha256: 'a'.repeat(64),
};
const docRow = (id: string, title: string, directory: string) => ({ ...DOC_BASE, id, title, directory });

function vaultClient() {
  const docs: Record<string, any> = {
    'doc:root': docRow('doc:root', '根文档', '资料'),
    'doc:nested': docRow('doc:nested', '子目录文档', '资料/子目录'),
    'doc:deep': docRow('doc:deep', '深层文档', '资料/子目录/深层'),
    'doc:z': docRow('doc:z', '归档文档', '归档'),
  };
  const all = Object.values(docs);
  const entries = all.map(d => ({
    id: d.id, title: d.title, directory: d.directory, tags: [], category: 'vault', status: 'active', updatedAt: '2026-12-20',
  }));
  const tree = {
    nodes: [
      { path: '资料', name: '资料', docCount: 1, itemIds: ['doc:root'], children: [
        { path: '资料/子目录', name: '子目录', docCount: 1, itemIds: ['doc:nested'], children: [
          { path: '资料/子目录/深层', name: '深层', docCount: 1, itemIds: ['doc:deep'], children: [] },
        ] },
      ] },
      { path: '归档', name: '归档', docCount: 1, itemIds: ['doc:z'], children: [] },
    ],
    items: entries, stats: { all: 4, vault: 4, feishu: 0, memory: 0, function: 0 },
    tags: ['AI'], scopeKinds: ['bot', 'project'], statuses: ['active', 'archived'],
  };
  return baseClient({
    getKnowledgeTree: vi.fn(async () => tree),
    listReaderItems: vi.fn(async (input?: { directory?: string; query?: string }) => all.filter(d =>
      (!input?.directory || d.directory === input.directory) && (!input?.query || `${d.title} ${d.bodyMarkdown}`.includes(input.query)))),
    getReaderItem: vi.fn(async (id: string) => docs[id]),
    listTrashDocs: vi.fn(async () => [
      { trashId: 'tr-1', docId: 'doc:old1', title: '旧文档', originalRelPath: '旧/旧文档.md', deletedAt: '2026-12-01', sizeBytes: 10 },
      { trashId: 'tr-2', docId: 'doc:old2', title: '待恢复', originalRelPath: '旧/待恢复.md', deletedAt: '2026-12-02', sizeBytes: 20 },
    ]),
    checkKnowledgeBrokenLinks: vi.fn(async () => [
      { docId: 'doc:nested', docTitle: '断链文', docRelPath: '资料/断链.md', lineNo: 7, targetRaw: '缺失目标', resolution: 'missing', candidates: [] },
      { docId: 'doc:nested', docTitle: '歧义文', docRelPath: '资料/歧义.md', lineNo: 3, targetRaw: '同名', resolution: 'ambiguous', candidates: ['甲', '乙'] },
    ]),
    listKnowledgeBatches: vi.fn(async () => [
      { batchId: 'b1', sourceKind: 'import', sourceLabel: '第一批', status: 'committed', docIds: ['a', 'b'], files: [], createdAt: '2026-12-20', rolledBackAt: null },
      { batchId: 'b2', sourceKind: 'import', sourceLabel: '第二批', status: 'rolled_back', docIds: ['c'], files: [], createdAt: '2026-12-21', rolledBackAt: '2026-12-22' },
    ]),
    rollbackKnowledgeBatch: vi.fn(async () => ({})),
  });
}

describe('查阅：全量目录树与治理', () => {
  it('目录树折叠展开、选中目录过滤、打开条目自动展开祖先', async () => {
    const client = vaultClient();
    render(<KnowledgePage client={client as never} openSession={vi.fn()} />);
    await screen.findByText('还没有知识文档');
    fireEvent.click(screen.getByRole('button', { name: '查阅' }));
    await waitFor(() => expect(client.getKnowledgeTree).toHaveBeenCalled());
    // 现行查阅页默认展示条目列表，目录树与治理收在「目录与筛选」面板内（Reader.tsx browse）。
    fireEvent.click(screen.getByRole('button', { name: '目录与筛选' }));
    await waitFor(() => expect(document.querySelector('[data-tree-path="资料"]')).toBeTruthy());
    await waitFor(() => expect(document.querySelector('[data-tree-path="资料/子目录"]')).toBeTruthy());
    expect(document.querySelector('[data-tree-path="资料/子目录/深层"]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '收起 资料' }));
    await waitFor(() => expect(document.querySelector('[data-tree-path="资料/子目录"]')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: '展开 资料' }));
    await waitFor(() => expect(document.querySelector('[data-tree-path="资料/子目录"]')).toBeTruthy());
    fireEvent.click(document.querySelector('[data-tree-path="资料/子目录"]') as HTMLElement);
    await waitFor(() => expect(client.listReaderItems).toHaveBeenLastCalledWith(expect.objectContaining({ directory: '资料/子目录' })));
    await screen.findByRole('button', { name: /子目录文档/ });
    fireEvent.click(screen.getByRole('button', { name: /子目录文档/ }));
    await waitFor(() => expect(client.getReaderItem).toHaveBeenCalledWith('doc:nested'));
    await screen.findByRole('article', { name: '子目录文档' });
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索文档、记忆与职能' }), { target: { value: '深层' } });
    await screen.findByRole('article', { name: '深层文档' });
    await waitFor(() => expect(document.querySelector('[data-tree-path="资料/子目录/深层"]')).toBeTruthy());
    // 选中目录会回到条目列表（browse=false）；内容分类/作用域筛选在「目录与筛选」面板内，先重新展开。
    fireEvent.click(screen.getByRole('button', { name: '目录与筛选' }));
    // 现行目录面板把内容分类收为「内容来源」按钮组（VaultTree.tsx shelf-types），作用域筛选收在可展开的 details 里。
    const cats = document.querySelector('.shelf-types') as HTMLElement;
    fireEvent.click(within(cats).getByRole('button', { name: /^记忆/ }));
    await waitFor(() => expect(client.getKnowledgeTree).toHaveBeenLastCalledWith(expect.objectContaining({ category: 'memory' })));
    fireEvent.click(screen.getByText(/按范围、状态或标签筛选/));
    fireEvent.change(screen.getByLabelText('作用域筛选'), { target: { value: 'project' } });
    await waitFor(() => expect(client.getKnowledgeTree).toHaveBeenLastCalledWith(expect.objectContaining({ scopeKind: 'project' })));
  });

  it('回收站恢复/永久删除传 trashId；断链、批次、重建图谱关联与补齐标签', async () => {
    const client = vaultClient();
    render(<KnowledgePage client={client as never} openSession={vi.fn()} />);
    await screen.findByText('还没有知识文档');
    fireEvent.click(screen.getByRole('button', { name: '查阅' }));
    await waitFor(() => expect(client.getKnowledgeTree).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: '目录与筛选' }));
    fireEvent.click(screen.getByRole('button', { name: '书房治理' }));
    expect(client.listTrashDocs).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '查看回收站' }));
    await screen.findByText('旧文档');
    const rowOf = (text: string) => screen.getByText(text).closest('.n1k-gov-row') as HTMLElement;
    fireEvent.click(within(rowOf('旧文档')).getByRole('button', { name: '永久删除' }));
    expect(client.purgeTrashedDoc).not.toHaveBeenCalled();
    expect(screen.getByText('永久删除「旧文档」不可恢复，确认删除这条回收记录吗？')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '确认永久删除' }));
    await waitFor(() => expect(client.purgeTrashedDoc).toHaveBeenCalledWith('tr-1'));
    expect(client.purgeTrashedDoc.mock.calls[0][0]).toBe('tr-1');
    fireEvent.click(within(rowOf('待恢复')).getByRole('button', { name: '恢复' }));
    await waitFor(() => expect(client.restoreTrashedDoc).toHaveBeenCalledWith('tr-2'));
    fireEvent.click(screen.getByRole('button', { name: '断链检查' }));
    fireEvent.click(screen.getByRole('button', { name: '检查断链' }));
    await screen.findByText('断链文');
    expect(screen.getByText('目标不存在')).toBeTruthy();
    expect(screen.getByText('有歧义（候选：甲、乙）')).toBeTruthy();
    client.getReaderItem.mockClear();
    fireEvent.click(within(rowOf('断链文')).getByRole('button', { name: '打开原文' }));
    await waitFor(() => expect(client.getReaderItem).toHaveBeenCalledWith('doc:nested'));
    expect(client.getReaderItem).not.toHaveBeenCalledWith('doc:doc:nested');
    // 打开原文会退出目录与筛选面板回到正文；后续治理操作前先重新展开。
    fireEvent.click(screen.getByRole('button', { name: '目录与筛选' }));
    fireEvent.click(screen.getByRole('button', { name: '批次与回滚' }));
    fireEvent.click(screen.getByRole('button', { name: '导入批次' }));
    await screen.findByText('第一批');
    expect(screen.getByText(/2 篇文档/)).toBeTruthy();
    expect(screen.getAllByText(/已入库/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/已回滚/).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: '回滚此批次' }));
    expect(client.rollbackKnowledgeBatch).not.toHaveBeenCalled();
    expect(screen.getByText('只回滚本批次未被人后续修改的内容，确认回滚？')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '确认回滚' }));
    await waitFor(() => expect(client.rollbackKnowledgeBatch).toHaveBeenCalledWith('b1'));
    fireEvent.click(screen.getByRole('button', { name: '图谱与标签维护' }));
    fireEvent.click(screen.getByRole('button', { name: '重建图谱关联' }));
    await screen.findByText('已扫描 12 条，新建 3 条图谱关联');
    expect(document.body.textContent).not.toContain('修复断链');
    expect(screen.getByText('刷新记忆间的图谱关系；文档之间的链接在编辑时已自动更新')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '补齐标签' }));
    await screen.findByText('已检查 5 篇，新增 2 个标签');
  });
});

function corpusFixture() {
  const session = {
    host: 'dsh', sessionId: 's-host-1', volumeId: 'v1', sessionUid: 'su-1', title: '预算讨论', workspace: '/w',
    projectId: 'p1', botId: 'b1', botName: '小鲸', lastEventAt: '2026-12-20T10:00:00Z', segmentCount: 12,
  };
  const group = { ...session, hitCount: 2, hits: [
    { segmentId: 101, volumeId: 'v1', loc: 't1', role: 'user', occurredAt: '2026-12-20T10:00:00Z',
      snippet: '预算 <img src=x onerror=alert(1)> 的 <b>原文</b> 预算' },
    { segmentId: 102, volumeId: 'v1', loc: 't2', role: 'assistant', occurredAt: '2026-12-20T10:01:00Z', snippet: '另一个 预算 片段' },
  ] };
  const transcript = { session, segments: [
    { id: 101, loc: 't1', role: 'user', recordKind: 'dialogue', occurredAt: '2026-12-20T10:00:00Z', text: '预算 原文', truncated: false },
  ], hasMoreBefore: false, hasMoreAfter: false };
  return { session, group, transcript };
}

describe('语料：搜索、高亮、锚点', () => {
  it('回车才搜索；分组卡片 hitCount 与纯文本 mark 高亮；点 hit 用 anchorSegmentId 打开', async () => {
    const fx = corpusFixture();
    const client = baseClient({
      listCorpusSessions: vi.fn(async () => ({ items: [fx.session], nextCursor: null, warnings: [] })),
      searchCorpus: vi.fn(async () => ({ items: [fx.group], nextCursor: null, warnings: [] })),
      getCorpusTranscript: vi.fn(async () => fx.transcript),
      getCorpusFacets: vi.fn(async () => ({ ...EMPTY_FACETS, warnings: ['部分冷卷暂时离线，已跳过'] })),
    });
    render(<KnowledgePage client={client as never} openSession={vi.fn()} />);
    await waitFor(() => expect(client.getKnowledgeGraph).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: '语料' }));
    await screen.findByText('预算讨论');
    expect(screen.getByRole('status').textContent).toContain('部分冷卷暂时离线');
    fireEvent.click(screen.getByRole('button', { name: /预算讨论/ }));
    await waitFor(() => expect(client.getCorpusTranscript).toHaveBeenCalledWith(expect.objectContaining({
      host: 'dsh', sessionId: 's-host-1', volumeId: 'v1', limit: 40 })));
    const search = screen.getByRole('searchbox', { name: '搜索语料原话' });
    fireEvent.change(search, { target: { value: '预算' } });
    expect(client.searchCorpus).not.toHaveBeenCalled();
    fireEvent.keyDown(search, { key: 'Enter' });
    await waitFor(() => expect(client.searchCorpus).toHaveBeenCalledWith(expect.objectContaining({ q: '预算', limit: 30 })));
    await screen.findByText(/命中 2 处/);
    expect(document.querySelectorAll('mark').length).toBeGreaterThan(0);
    expect(document.querySelector('img')).toBeNull();
    expect(document.querySelector('b')).toBeNull();
    expect(document.body.textContent).toContain('<img src=x onerror=alert(1)>');
    fireEvent.click(document.querySelector('.n1k-chit') as HTMLElement);
    await waitFor(() => expect(client.getCorpusTranscript).toHaveBeenLastCalledWith(expect.objectContaining({
      anchorSegmentId: 101, volumeId: 'v1', host: 'dsh', sessionId: 's-host-1', limit: 40 })));
  });
});

describe('语料阅读器：窗口化翻页与工具折叠', () => {
  function readerClient() {
    const session = corpusFixture().session;
    const seg = (id: number, text: string, extra: Record<string, unknown> = {}) => ({
      id, loc: `l${id}`, role: 'user', recordKind: 'dialogue', occurredAt: '2026-12-20T10:00:00Z', text, truncated: false, ...extra,
    });
    const first = { session, segments: [
      seg(100, '最早的对话'), seg(101, '运行了一条很长的命令摘要', { recordKind: 'tool_summary', toolName: '终端', toolStatus: '成功', collapsed: true, text: '运行了一条很长的命令摘要' }), seg(102, '最新一段'),
    ], hasMoreBefore: true, hasMoreAfter: true };
    const client = baseClient({
      getCorpusTranscript: vi.fn(async (input: Record<string, any>) => {
        if (input.before === 100) return { session, segments: [seg(99, '更早的对话'), seg(100, '最早的对话')], hasMoreBefore: false, hasMoreAfter: false };
        if (input.after === 102) return { session, segments: [seg(102, '最新一段'), seg(103, '更新的内容')], hasMoreBefore: false, hasMoreAfter: false };
        return first;
      }),
      getCorpusSegment: vi.fn(async () => ({ ...seg(101, '完整工具正文', { recordKind: 'tool_summary', toolName: '终端' }), text: '完整工具正文 详细内容' })),
    });
    return client;
  }
  it('before/after 翻页按 id 去重；工具段默认折叠，展开只取一次详情并缓存', async () => {
    const client = readerClient();
    render(<CorpusReader client={client as never} openSession={vi.fn()} selection={{ ref: { host: 'dsh', sessionId: 's-host-1', volumeId: 'v1' } }} />);
    await screen.findByText('最早的对话');
    expect(screen.getByText('终端')).toBeTruthy();
    expect(screen.queryByText('完整工具正文 详细内容')).toBeNull();
    const toggle = document.querySelector('.n1k-ctoolrow') as HTMLElement;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);
    await screen.findByText('完整工具正文 详细内容');
    expect(client.getCorpusSegment).toHaveBeenCalledTimes(1);
    expect(client.getCorpusSegment).toHaveBeenCalledWith({ segmentId: 101, volumeId: 'v1' });
    fireEvent.click(document.querySelector('.n1k-ctoolrow') as HTMLElement);
    expect(screen.queryByText('完整工具正文 详细内容')).toBeNull();
    fireEvent.click(document.querySelector('.n1k-ctoolrow') as HTMLElement);
    await screen.findByText('完整工具正文 详细内容');
    expect(client.getCorpusSegment).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: /加载更早的对话/ }));
    await waitFor(() => expect(client.getCorpusTranscript).toHaveBeenCalledWith(expect.objectContaining({ before: 100, limit: 40 })));
    await screen.findByText('更早的对话');
    expect(document.querySelectorAll('[data-segment-id]').length).toBe(4);
    fireEvent.click(screen.getByRole('button', { name: /加载更新内容/ }));
    await waitFor(() => expect(client.getCorpusTranscript).toHaveBeenCalledWith(expect.objectContaining({ after: 102, limit: 40 })));
    await screen.findByText('更新的内容');
    expect(document.querySelectorAll('[data-segment-id]').length).toBe(5);
  });
});

describe('语料联动回执', () => {
  const session = corpusFixture().session;
  const text = '请参考 https://example.com/spec 里的说明，原文照抄。';
  function linkClient() {
    return baseClient({
      getCorpusTranscript: vi.fn(async () => ({ session, segments: [
        { id: 7, loc: 'l7', role: 'user', recordKind: 'dialogue', occurredAt: '2026-12-20T10:00:00Z', text, truncated: false },
      ], hasMoreBefore: false, hasMoreAfter: false })),
    });
  }
  it('摘录为记忆：改写被拒、原文通过后只提示待核对', async () => {
    const client = linkClient();
    render(<CorpusReader client={client as never} openSession={vi.fn()} selection={{ ref: { host: 'dsh', sessionId: 's-host-1', volumeId: 'v1' } }} />);
    await screen.findByText(text);
    fireEvent.click(screen.getByRole('button', { name: '摘录为记忆' }));
    const area = screen.getByLabelText('摘录内容') as HTMLTextAreaElement;
    expect(area.value).toBe(text);
    fireEvent.change(area, { target: { value: '改写的摘要' } });
    fireEvent.click(screen.getByRole('button', { name: '提交摘录' }));
    expect(await screen.findByText('请保持原话原文，不要改写摘录内容')).toBeTruthy();
    expect(client.excerptCorpusToMemory).not.toHaveBeenCalled();
    fireEvent.change(area, { target: { value: '请参考 https://example.com/spec' } });
    fireEvent.click(screen.getByRole('button', { name: '提交摘录' }));
    await waitFor(() => expect(client.excerptCorpusToMemory).toHaveBeenCalledWith(expect.objectContaining({
      segmentId: 7, volumeId: 'v1', text: '请参考 https://example.com/spec' })));
    expect(await screen.findByText('已提交记忆准入，待核对后生效')).toBeTruthy();
  });
  it('收入资料：先弹确认框，再走通用资料库接口并显示真实回执', async () => {
    const client = linkClient();
    const calls: Array<{ body: Record<string, unknown> }> = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, data: { saved: true, id: 'lib-1' }, error: null, meta: {} }) } as unknown as Response;
    }));
    render(<CorpusReader client={client as never} openSession={vi.fn()} selection={{ ref: { host: 'dsh', sessionId: 's-host-1', volumeId: 'v1' } }} />);
    await screen.findByText(text);
    fireEvent.click(screen.getByRole('button', { name: '收入资料' }));
    const dialog = await screen.findByRole('dialog', { name: '收入项目资料确认' });
    expect(within(dialog).getByText(/https:\/\/example\.com\/spec/)).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText('资料类型'), { target: { value: 'artifact' } });
    fireEvent.change(within(dialog).getByLabelText('资料说明'), { target: { value: '来自语料的项目成果链接' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认收入' }));
    await waitFor(() => expect(calls[0]?.body).toEqual(expect.objectContaining({
      action: 'save', projectId: 'p1', input: expect.objectContaining({ kind: 'artifact', location: 'https://example.com/spec', note: '来自语料的项目成果链接' }),
    })));
    expect(await within(dialog).findByText('已收入项目资料，可在资料管理中查看。')).toBeTruthy();
    expect(client.proposeCorpusResource).not.toHaveBeenCalled();
  });
});

describe('语料列表：游标分页与竞态（复审）', () => {
  it('游标翻页按会话键去重，nextCursor 归空后不再加载更多', async () => {
    const a = corpusSessionOf('s1', '会话一'), b = corpusSessionOf('s2', '会话二'), c = corpusSessionOf('s3', '会话三');
    const client = baseClient({
      listCorpusSessions: vi.fn(async (input: any) => input?.cursor === 'cur1'
        ? { items: [b, c], nextCursor: undefined, warnings: [] }
        : { items: [a, b], nextCursor: 'cur1', warnings: [] }),
    });
    render(<Corpus client={client as never} openSession={vi.fn()} />);
    await screen.findByText('会话一');
    expect(document.querySelectorAll('.n1k-ccard').length).toBe(2);
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
    await screen.findByText('会话三');
    expect(document.querySelectorAll('.n1k-ccard').length).toBe(3);
    expect(client.listCorpusSessions.mock.calls[1][0].cursor).toBe('cur1');
    expect(screen.queryByRole('button', { name: '加载更多' })).toBeNull();
    expect(screen.getByText('已加载全部匹配结果')).toBeTruthy();
    expect(client.listCorpusSessions).toHaveBeenCalledTimes(2);
  });
  it('修改左侧筛选后从第一页重拉且不带旧游标，旧列表被替换', async () => {
    const a = corpusSessionOf('s1', '筛选前会话'), b = corpusSessionOf('s2', '翻页会话'), c = corpusSessionOf('s3', '筛选后的会话');
    const client = baseClient({
      getCorpusFacets: vi.fn(async () => ({ ...EMPTY_FACETS, projects: [{ id: 'p1', name: '甲项目' }] })),
      listCorpusSessions: vi.fn(async (input: any) => {
        if (input?.projectId === 'p1') return { items: [c], nextCursor: null, warnings: [] };
        if (input?.cursor === 'cur1') return { items: [b], nextCursor: null, warnings: [] };
        return { items: [a], nextCursor: 'cur1', warnings: [] };
      }),
    });
    render(<Corpus client={client as never} openSession={vi.fn()} />);
    await screen.findByText('筛选前会话');
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
    await screen.findByText('翻页会话');
    // 筛选面板默认收起（Corpus.tsx filters 初值 false），先展开再选项目。
    fireEvent.click(screen.getByRole('button', { name: '筛选' }));
    await screen.findByRole('option', { name: '甲项目' });
    fireEvent.change(screen.getByLabelText('项目筛选'), { target: { value: 'p1' } });
    fireEvent.click(screen.getByRole('button', { name: /^返回结果/ }));
    await screen.findByText('筛选后的会话');
    const last = client.listCorpusSessions.mock.calls.at(-1)![0];
    expect(last.projectId).toBe('p1');
    expect(last.cursor).toBeUndefined();
    expect(screen.queryByText('筛选前会话')).toBeNull();
    expect(screen.queryByText('翻页会话')).toBeNull();
  });
  it('慢的旧搜索响应晚到不覆盖新搜索结果', async () => {
    const base = corpusSessionOf('s1', '旧搜索会话');
    const fresh = corpusSessionOf('s2', '新搜索会话');
    let oldResolve!: (v: any) => void;
    const oldPage = new Promise<any>(resolve => { oldResolve = resolve; });
    const client = baseClient({
      searchCorpus: vi.fn((input: any) => input.q === '旧词' ? oldPage
        : Promise.resolve({ items: [{ ...fresh, hitCount: 1, hits: [] }], nextCursor: null, warnings: [] })),
    });
    render(<Corpus client={client as never} openSession={vi.fn()} />);
    await waitFor(() => expect(client.listCorpusSessions).toHaveBeenCalled());
    const input = screen.getByRole('searchbox', { name: '搜索语料原话' });
    fireEvent.change(input, { target: { value: '旧词' } }); fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(client.searchCorpus).toHaveBeenCalledTimes(1));
    fireEvent.change(input, { target: { value: '新词' } }); fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(client.searchCorpus).toHaveBeenCalledTimes(2));
    await screen.findByText('新搜索会话');
    await act(async () => { oldResolve({ items: [{ ...base, hitCount: 1, hits: [] }], nextCursor: null, warnings: [] }); await oldPage; });
    expect(screen.queryByText('旧搜索会话')).toBeNull();
    expect(screen.getByText('新搜索会话')).toBeTruthy();
  });
  it('慢的旧会话正文晚到不覆盖新选中会话的正文', async () => {
    const old = corpusSessionOf('s-old', '旧会话卡片'), fresh = corpusSessionOf('s-new', '新会话卡片');
    let oldResolve!: (v: any) => void;
    const oldPage = new Promise<any>(resolve => { oldResolve = resolve; });
    const client = baseClient({
      listCorpusSessions: vi.fn(async () => ({ items: [old, fresh], nextCursor: null, warnings: [] })),
      getCorpusTranscript: vi.fn((input: any) => input.sessionId === 's-old' ? oldPage : Promise.resolve({
        session: fresh, segments: [{ id: 1, loc: 'l1', role: 'user', recordKind: 'dialogue', occurredAt: '', text: '新会话的正文', truncated: false }],
        hasMoreBefore: false, hasMoreAfter: false,
      })),
    });
    render(<Corpus client={client as never} openSession={vi.fn()} />);
    await screen.findByText('旧会话卡片');
    fireEvent.click(screen.getByRole('button', { name: /旧会话卡片/ }));
    await waitFor(() => expect(client.getCorpusTranscript).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: /新会话卡片/ }));
    await screen.findByText('新会话的正文');
    await act(async () => { oldResolve({ session: old, segments: [{ id: 2, loc: 'l2', role: 'user', recordKind: 'dialogue', occurredAt: '', text: '旧会话的正文', truncated: false }], hasMoreBefore: false, hasMoreAfter: false }); await oldPage; });
    expect(screen.queryByText('旧会话的正文')).toBeNull();
    expect(screen.getByText('新会话的正文')).toBeTruthy();
  });
});

describe('语料详情失败可重试（复审）', () => {
  it('工具段与普通截断段展开失败均显示错误并可重试', async () => {
    const session = corpusSessionOf('s1', '详情重试');
    const seg50 = { id: 50, loc: 'l50', role: 'user', recordKind: 'dialogue', occurredAt: '', text: '截断的原文', truncated: true };
    const seg51 = { id: 51, loc: 'l51', role: 'assistant', recordKind: 'tool_summary', occurredAt: '', text: '工具摘要原文', truncated: false, toolName: '终端', toolStatus: '失败', collapsed: true };
    let n50 = 0, n51 = 0;
    const client = baseClient({
      getCorpusTranscript: vi.fn(async () => ({ session, segments: [seg50, seg51], hasMoreBefore: false, hasMoreAfter: false })),
      getCorpusSegment: vi.fn(async (input: any) => {
        if (input.segmentId === 50) { n50++; if (n50 === 1) throw new Error('普通段详情失败'); return { ...seg50, text: '普通段完整正文' }; }
        if (input.segmentId === 51) { n51++; if (n51 === 1) throw new Error('工具详情失败'); return { ...seg51, text: '工具段完整正文' }; }
        throw new Error('未知段');
      }),
    });
    render(<CorpusReader client={client as never} openSession={vi.fn()} selection={{ ref: { host: 'dsh', sessionId: 's1', volumeId: 'v1' } }} />);
    await screen.findByText('截断的原文');
    fireEvent.click(screen.getByRole('button', { name: '展开完整段' }));
    await screen.findByText('普通段详情失败');
    const alert50 = screen.getByRole('alert');
    fireEvent.click(within(alert50).getByRole('button', { name: '重试' }));
    await screen.findByText('普通段完整正文');
    fireEvent.click(document.querySelector('.n1k-ctoolrow') as HTMLElement);
    await screen.findByText('工具详情失败');
    const alert51 = screen.getByRole('alert');
    fireEvent.click(within(alert51).getByRole('button', { name: '重试' }));
    await screen.findByText('工具段完整正文');
  });
});

describe('待核对提案核对入口（复审 P1）', () => {
  it('普通 mem 正式记忆没有核对按钮；proposal 待核对条目才有并可提交', async () => {
    const mem = { ...DOC_BASE, id: 'mem:m1', title: '正式记忆', directory: '记忆', side: 'memory' as const, category: '约定', canEdit: false, version: undefined, sha256: undefined };
    const proposal = { ...mem, id: 'proposal:p1', title: '待核对提案', category: '待核对记忆', status: 'proposed' };
    const entries = [
      { id: mem.id, title: mem.title, directory: '记忆', tags: [], category: 'memory', status: 'active', updatedAt: '2026-12-20' },
      { id: proposal.id, title: proposal.title, directory: '记忆', tags: [], category: 'memory', status: 'proposed', updatedAt: '2026-12-20' },
    ];
    const client = baseClient({
      getKnowledgeTree: vi.fn(async () => ({ nodes: [{ path: '记忆', name: '记忆', docCount: 2, itemIds: [mem.id, proposal.id], children: [] }],
        items: entries, stats: { all: 2, vault: 0, feishu: 0, memory: 2, function: 0 }, tags: [], scopeKinds: [], statuses: [] })),
      listReaderItems: vi.fn(async () => [mem, proposal]),
      getReaderItem: vi.fn(async (id: string) => id === 'proposal:p1' ? proposal : mem),
    });
    render(<KnowledgePage client={client as never} openSession={vi.fn()} />);
    await screen.findByText('还没有知识文档');
    fireEvent.click(screen.getByRole('button', { name: '查阅' }));
    await screen.findByRole('article', { name: '正式记忆' });
    expect(screen.queryByRole('button', { name: '核对通过' })).toBeNull();
    expect(screen.queryByRole('button', { name: '驳回' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /待核对提案/ }));
    await screen.findByRole('article', { name: '待核对提案' });
    fireEvent.click(screen.getByRole('button', { name: '核对通过' }));
    await waitFor(() => expect(client.reviewMemoryItem).toHaveBeenCalledWith({ memoryId: 'proposal:p1', action: 'approve' }));
    // After approve, detail.retry() remounts Document (useRead revision guard); findByRole uses MutationObserver
    // to observe the remounted button deterministically instead of fixed-interval polling.
    const rejectBtn = await screen.findByRole('button', { name: '驳回' }, { timeout: 5000 }) as HTMLButtonElement;
    await waitFor(() => expect(rejectBtn.disabled).toBe(false), { timeout: 5000 });
    fireEvent.click(rejectBtn);
    await waitFor(() => expect(client.reviewMemoryItem).toHaveBeenLastCalledWith({ memoryId: 'proposal:p1', action: 'reject' }));
    expect(client.reviewMemoryItem).toHaveBeenCalledTimes(2);
  });
});

describe('语料阅读器复审：请求归属·滚动快照·锚点定位', () => {
  const seg = (id: number, text: string) => ({ id, loc: `l${id}`, role: 'user', recordKind: 'dialogue', occurredAt: '', text, truncated: false });
  it('旧摘录提交迟到时不关闭新会话表单、不写新回执', async () => {
    const one = corpusSessionOf('s-one', '会话一'), two = corpusSessionOf('s-two', '会话二');
    let resolveOld!: (v: any) => void;
    const oldCall = new Promise<any>(resolve => { resolveOld = resolve; });
    const client = baseClient({
      getCorpusTranscript: vi.fn(async (input: any) => ({ session: input.sessionId === 's-one' ? one : two,
        segments: [seg(7, input.sessionId === 's-one' ? '原话一' : '新原话')], hasMoreBefore: false, hasMoreAfter: false })),
      excerptCorpusToMemory: vi.fn(() => oldCall),
    });
    const view = render(<CorpusReader client={client as never} openSession={vi.fn()} selection={{ ref: { host: 'dsh', sessionId: 's-one', volumeId: 'v1' } }} />);
    await screen.findByText('原话一');
    fireEvent.click(screen.getByRole('button', { name: '摘录为记忆' }));
    fireEvent.click(screen.getByRole('button', { name: '提交摘录' }));
    await waitFor(() => expect(client.excerptCorpusToMemory).toHaveBeenCalled());
    view.rerender(<CorpusReader client={client as never} openSession={vi.fn()} selection={{ ref: { host: 'dsh', sessionId: 's-two', volumeId: 'v1' } }} />);
    await screen.findByText('新原话');
    fireEvent.click(screen.getByRole('button', { name: '摘录为记忆' }));
    expect(screen.getByLabelText('摘录内容')).toBeTruthy();
    await act(async () => { resolveOld({ memoryId: 'm-old', status: 'pending' }); await oldCall; });
    expect(screen.queryByText('已提交记忆准入，待核对后生效')).toBeNull();
    expect(screen.getByLabelText('摘录内容')).toBeTruthy();
  });
  it('向上前插的滚动快照不被先完成的向后追加消费', async () => {
    const session = corpusSessionOf('s-scroll', '滚动会话');
    let beforeResolve!: (v: any) => void; let afterResolve!: (v: any) => void;
    const client = baseClient({
      getCorpusTranscript: vi.fn((input: any) => {
        if (input.before === 100) return new Promise(resolve => { beforeResolve = resolve; });
        if (input.after === 102) return new Promise(resolve => { afterResolve = resolve; });
        return Promise.resolve({ session, segments: [seg(100, '段100'), seg(101, '段101'), seg(102, '段102')], hasMoreBefore: true, hasMoreAfter: true });
      }),
    });
    render(<CorpusReader client={client as never} openSession={vi.fn()} selection={{ ref: { host: 'dsh', sessionId: 's-scroll', volumeId: 'v1' } }} />);
    await screen.findByText('段100');
    const scroller = document.querySelector('.n1k-cscroll') as HTMLElement;
    let h = 1000; let top = 100;
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => h });
    Object.defineProperty(scroller, 'scrollTop', { configurable: true, get: () => top, set: (v: number) => { top = v; } });
    fireEvent.click(screen.getByRole('button', { name: /加载更早的对话/ }));
    await waitFor(() => expect(beforeResolve).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /加载更新内容/ }));
    await waitFor(() => expect(afterResolve).toBeTruthy());
    h = 1200;
    await act(async () => { afterResolve({ session, segments: [seg(102, '段102'), seg(103, '段103')], hasMoreBefore: false, hasMoreAfter: false }); });
    expect(top).toBe(100);
    h = 1400;
    await act(async () => { beforeResolve({ session, segments: [seg(99, '段99'), seg(100, '段100')], hasMoreBefore: false, hasMoreAfter: false }); });
    expect(top).toBe(500);
  });
  it('带 anchorSegmentId 打开时把锚点段滚动到视野中央且只滚一次', async () => {
    const session = corpusSessionOf('s-anchor', '锚点会话');
    const scrollIntoView = vi.fn();
    const original = (Element.prototype as any).scrollIntoView;
    (Element.prototype as any).scrollIntoView = scrollIntoView;
    try {
      const client = baseClient({
        getCorpusTranscript: vi.fn(async () => ({ session, segments: [seg(100, '段100'), seg(101, '段101'), seg(102, '段102')], hasMoreBefore: true, hasMoreAfter: false })),
      });
      render(<CorpusReader client={client as never} openSession={vi.fn()} selection={{ ref: { host: 'dsh', sessionId: 's-anchor', volumeId: 'v1' }, anchorSegmentId: 102 }} />);
      await screen.findByText('段102');
      await waitFor(() => expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center' }));
      expect(scrollIntoView.mock.instances[0]?.dataset?.segmentId).toBe('102');
      fireEvent.click(screen.getByRole('button', { name: /加载更早的对话/ }));
      await waitFor(() => expect(client.getCorpusTranscript).toHaveBeenCalledTimes(2));
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
    } finally { (Element.prototype as any).scrollIntoView = original; }
  });
});

describe("G4 frontend Codex polish guards", () => {
  it("blocks tool-segment excerpt submission until full detail has loaded", async () => {
    const session = corpusSessionOf('s-tool-guard', '工具段原文保护');
    const segTool = { id: 77, loc: 'l77', role: 'assistant', recordKind: 'tool_summary', occurredAt: '', text: '工具摘要片段', truncated: false, toolName: '终端', toolStatus: '成功', collapsed: true };
    const client = baseClient({
      getCorpusTranscript: vi.fn(async () => ({ session, segments: [segTool], hasMoreBefore: false, hasMoreAfter: false })),
      getCorpusSegment: vi.fn(() => new Promise(() => {})),
    });
    const view = render(<CorpusReader client={client as never} openSession={vi.fn()} selection={{ ref: { host: 'dsh', sessionId: 's-tool-guard', volumeId: 'v1' } }} />);
    await screen.findByText('终端');
    fireEvent.click(document.querySelector('.n1k-ctoolrow') as HTMLElement);
    const segBox = view.container.querySelector('[data-segment-id="77"]') as HTMLElement;
    fireEvent.click(within(segBox).getByRole('button', { name: '摘录为记忆' }));
    fireEvent.click(within(segBox).getByRole('button', { name: '提交摘录' }));
    const alertText = within(segBox).getByRole('alert').textContent || '';
    expect(alertText).toContain('完整原文');
    expect(client.excerptCorpusToMemory).not.toHaveBeenCalled();
  });

  it("rollback batch still notifies parent onChanged when post-rollback list refresh fails", async () => {
    const batch = { batchId: 'b-rollback', sourceKind: 'import', sourceLabel: '待回滚批次甲', status: 'committed', docIds: ['a'], files: [], createdAt: '2026-12-20', rolledBackAt: null };
    let listCalls = 0;
    const client = baseClient({
      listKnowledgeBatches: vi.fn(async () => { listCalls += 1; if (listCalls === 1) return [batch]; throw new Error('刷新网络抖动'); }),
      rollbackKnowledgeBatch: vi.fn(async () => ({ ok: true })),
    });
    const onChanged = vi.fn();
    render(<VaultGovernance client={client as never} onChanged={onChanged} onOpenItem={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /书房治理/ }));
    fireEvent.click(screen.getByRole('button', { name: '批次与回滚' }));
    fireEvent.click(screen.getByRole('button', { name: '导入批次' }));
    await screen.findByText('待回滚批次甲');
    fireEvent.click(screen.getByRole('button', { name: '回滚此批次' }));
    fireEvent.click(screen.getByRole('button', { name: '确认回滚' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('status').textContent).toContain('已回滚该批次');
    const alertText = screen.getByRole('alert').textContent || '';
    expect(alertText).toContain('刷新失败');
    expect(client.rollbackKnowledgeBatch).toHaveBeenCalledTimes(1);
  });

  it("clears previously selected corpus session when filter changes so right pane stops showing stale session", async () => {
    const sOld = corpusSessionOf('s-filter-old', '旧筛会话甲');
    const client = baseClient({
      listCorpusSessions: vi.fn(async () => ({ items: [sOld], nextCursor: null, warnings: [] })),
      getCorpusTranscript: vi.fn(async () => ({
        session: sOld,
        segments: [{ id: 1, loc: 'l1', role: 'user', recordKind: 'dialogue', occurredAt: '', text: '只属于旧筛选的正文标记ABC', truncated: false }],
        hasMoreBefore: false, hasMoreAfter: false,
      })),
    });
    render(<Corpus client={client as never} openSession={vi.fn()} />);
    await screen.findByText('旧筛会话甲');
    fireEvent.click(screen.getByRole('button', { name: /旧筛会话甲/ }));
    await screen.findByText('只属于旧筛选的正文标记ABC');
    fireEvent.click(screen.getByRole('button', { name: '筛选' }));
    fireEvent.click(screen.getByLabelText('包含冷归档卷（按需加载较慢）'));
    expect(await screen.findByText('选一个会话，或输入记得的几个词，回到当时的对话。')).toBeTruthy();
    expect(screen.queryByText('只属于旧筛选的正文标记ABC')).toBeNull();
  });

  it("closes open create-document form when document edit lock engages", async () => {
    const client = baseClient();
    const props = { client: client as never, openSession: vi.fn(), query: '', initialSide: 'knowledge' as const, onLock: vi.fn(), onLocate: vi.fn(), onChange: vi.fn() };
    const view = render(<Reader {...props} locked={false} />);
    await waitFor(() => expect(client.listReaderItems).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: /新建文档/ }));
    expect(screen.queryByLabelText('新建标题')).toBeTruthy();
    view.rerender(<Reader {...props} locked={true} />);
    expect(screen.queryByLabelText('新建标题')).toBeNull();
  });
});
