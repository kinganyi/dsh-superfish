// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import KnowledgePage, { KnowledgePage as NamedPage } from '../src/client/stage-n1/knowledge/index.tsx';
import { Graph, INITIAL_GRAPH_VIEW } from '../src/client/stage-n1/knowledge/Graph.tsx';
import { positionNodes } from '../src/client/stage-n1/knowledge/layout.ts';
import type { KnowledgeApiClient, N1GraphNode, N1KnowledgeGraphPayload, N1ReaderItem } from '../src/shared/stage-n1-contracts.ts';
import type { N1KnowledgeGraphPayloadV3 } from '../src/shared/knowledge-graph-v3-contract.ts';

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const BASE_SHA = 'a'.repeat(64);
const NEXT_SHA = 'b'.repeat(64);

function row(id: string, title: string, overrides: Partial<N1ReaderItem> = {}): N1ReaderItem {
  const doc = id.startsWith('doc:');
  return {
    id, title, side: doc ? 'knowledge' : 'memory', category: doc ? '笔记' : '约定', versionLabel: 'v2',
    directory: doc ? '资料' : '语句', bodyMarkdown: `正文：${title}`, relatedIds: [], relatedTitles: [], tags: [],
    sourceFilePath: null, sourceSessionId: null, sourceSessionTitle: null, provenanceText: null,
    updatedAt: '2026-12-14', canEdit: doc, version: 2, sha256: BASE_SHA, ...overrides,
  };
}

function fixture() {
  let items = [
    row('doc:a', '镜头清单', {
      bodyMarkdown: '# 镜头清单\n\n## 顺序\n\n先拍 **特写**，参考 [[剪辑稿]]。\n\n- 第一场\n- 第二场\n\n<script>不会执行()</script>',
      sourceFilePath: '资料/清单.md', sourceSessionId: 'host-44', sourceSessionTitle: '镜头讨论',
      relatedIds: ['doc:b'], relatedTitles: ['剪辑稿'], tags: ['AI 可用'],
    }),
    row('doc:b', '剪辑稿', { directory: '交接', canEdit: false, bodyMarkdown: '只保留原声。', relatedIds: ['mem:k'], relatedTitles: ['核对片尾'] }),
    row('mem:m', '从近景开始'), row('mem:k', '核对片尾', { bodyMarkdown: '保留黑场和收音。' }),
    row('skill:j', '混音', { category: '职能' }),
  ];
  let nodes: N1GraphNode[] = items.map((item, i) => ({
    id: i === 3 ? 'proposal:p1' : `node-${i}`, readerRef: item.id, title: item.title, subtitle: item.category, side: item.side,
    kind: item.side === 'knowledge' ? 'doc' : i === 4 ? 'skill' : 'memory', tags: i === 3 ? ['录音师'] : [],
    preview: `摘自${item.title}`, layer: ([1, 3, 1, 2, 3] as const)[i], pendingCheck: i === 3,
    clusterKey: item.directory,
  }));
  const graph = (): N1KnowledgeGraphPayload => ({
    knowledgeCount: { docs: 2, links: 1 }, memoryCount: { memories: 2, skills: 1 }, nodes,
    edges: [
      { id: 'a', side: 'knowledge', from: 'node-0', to: 'node-1' },
      { id: 'b', side: 'memory', from: 'node-2', to: 'node-0' },
      { id: 'c', side: 'knowledge', from: 'node-1', to: 'proposal:p1' },
    ],
  });
  const client = {
    getKnowledgeGraph: vi.fn(async () => graph()),
    getKnowledgeTree: vi.fn(async (input?: { category?: string; query?: string }) => {
      const source = items.filter(item => {
        const category = item.category === '职能' ? 'function' : item.side === 'knowledge' ? 'vault' : 'memory';
        if (input?.category && input.category !== 'all' && input.category !== category) return false;
        if (input?.query && !`${item.title} ${item.bodyMarkdown}`.includes(input.query)) return false;
        return true;
      });
      const directories = Array.from(new Set(source.map(item => item.directory).filter(Boolean)));
      const entries = source.map(item => ({
        id: item.id, title: item.title, directory: item.directory, tags: item.tags,
        category: item.category === '职能' ? 'function' : item.side === 'knowledge' ? 'vault' : 'memory',
        status: 'active', updatedAt: item.updatedAt,
      }));
      const count = (predicate: (item: N1ReaderItem) => boolean) => source.filter(predicate).length;
      return {
        nodes: directories.map(dir => ({
          path: dir, name: dir, children: [], docCount: source.filter(item => item.directory === dir).length,
          itemIds: source.filter(item => item.directory === dir).map(item => item.id),
        })),
        items: entries,
        stats: { all: source.length, vault: count(item => item.side === 'knowledge' && item.category !== '职能'),
          feishu: 0, memory: count(item => item.side === 'memory' && item.category !== '职能'),
          function: count(item => item.category === '职能') },
        tags: Array.from(new Set(source.flatMap(item => item.tags))), scopeKinds: ['bot', 'project'], statuses: ['active', 'archived'],
      };
    }),
    listReaderItems: vi.fn<KnowledgeApiClient['listReaderItems']>(async input => items.filter(item =>
      (!input?.side || input.side === item.side) && (!input?.directory || input.directory === item.directory) &&
      (!input?.query || `${item.title} ${item.bodyMarkdown}`.includes(input.query)))),
    getReaderItem: vi.fn(async (id: string) => items.find(item => item.id === id)!),
    getItemProvenance: vi.fn(async (id: string) => ({ title: '原话出处', body: `录音讨论：${id}` })),
    reviewMemoryItem: vi.fn<KnowledgeApiClient['reviewMemoryItem']>(async ({ memoryId }) => {
      nodes = nodes.map(node => node.id === memoryId ? { ...node, pendingCheck: false } : node);
    }),
    excerptToMemory: vi.fn<KnowledgeApiClient['excerptToMemory']>(async () => ({ memoryId: 'under-review' })),
    updateReaderDocument: vi.fn(async (id: string, bodyMarkdown: string) => {
      const updated = { ...items.find(item => item.id === id)!, bodyMarkdown, versionLabel: 'v3', version: (items.find(item => item.id === id)?.version ?? 2) + 1, sha256: NEXT_SHA };
      items = items.map(item => item.id === id ? updated : item);
      return updated;
    }),
    trashReaderItem: vi.fn(async (id: string) => {
      items = items.filter(item => item.id !== id); nodes = nodes.filter(node => node.readerRef !== id);
    }),
  } satisfies KnowledgeApiClient;
  const openSession = vi.fn();
  const mount = () => render(<KnowledgePage client={client} openSession={openSession} />);
  return { client, openSession, graph, mount, items };
}

/** Same visibility rule as Testing Library's isInaccessible, applied only to candidates that already matched role and name. */
function isHiddenForAT(element: Element): boolean {
  const win = element.ownerDocument.defaultView;
  if (!win) return true;
  if (win.getComputedStyle(element).visibility === 'hidden') return true;
  for (let el: Element | null = element; el; el = el.parentElement) {
    if ((el as HTMLElement).hidden === true) return true;
    if (el.getAttribute('aria-hidden') === 'true') return true;
    if (win.getComputedStyle(el).display === 'none') return true;
  }
  return false;
}
/** Fast pre-filter only: a candidate found here is still re-verified by Testing Library's role + accessible-name query. */
function normText(value: string | null | undefined): string { return (value ?? '').replace(/\s+/g, ' ').trim(); }
function cheapNameMatches(el: Element, name: string | RegExp): boolean {
  const sources = [el.getAttribute('aria-label'), el.getAttribute('title'), el.textContent].map(normText).filter(Boolean);
  if (typeof name === 'string') { const want = normText(name); return sources.includes(want); }
  return sources.some(t => { name.lastIndex = 0; return name.test(t); });
}
const BUTTON_SELECTOR = 'button, [role~="button"], input[type="button"], input[type="submit"], input[type="reset"], input[type="image"]';
function assertOne<T>(matches: T[], label: string): T {
  if (matches.length !== 1) throw new Error(`Expected exactly one visible ${label}, got ${matches.length}`);
  return matches[0]!;
}
/**
 * Role + accessible-name + visible match (same contract as getByRole).
 * jsdom recomputes every button's accessible name (and styles) on each query, which is the suite's hot spot.
 * A uniquely labelled button is therefore re-verified with Testing Library in its parent's small subtree;
 * anything ambiguous (including aria-labelledby buttons) falls back to the full-screen query.
 */
function visibleByRole(role: string, name?: string | RegExp): HTMLElement {
  if (role === 'button' && name !== undefined) {
    const cheap = Array.from(document.querySelectorAll<HTMLElement>(BUTTON_SELECTOR))
      .filter(el => el.hasAttribute('aria-labelledby') || cheapNameMatches(el, name));
    if (cheap.length === 1) {
      const candidate = cheap[0]!;
      const parent = candidate.parentElement;
      if (parent) {
        const scoped = Array.from(within(parent).queryAllByRole('button', { name, hidden: true })).filter(el => !isHiddenForAT(el));
        if (scoped.length === 1 && scoped[0] === candidate) return candidate;
      }
    }
  }
  const matches = screen.getAllByRole(role, name === undefined ? { hidden: true } : { name, hidden: true }).filter(el => !isHiddenForAT(el));
  return assertOne(matches, `${role}${name === undefined ? '' : ` named ${String(name)}`}`);
}
function visibleWithin(root: HTMLElement, role: string, name?: string | RegExp): HTMLElement {
  const matches = within(root).getAllByRole(role, name === undefined ? { hidden: true } : { name, hidden: true }).filter(el => !isHiddenForAT(el));
  return assertOne(matches, `${role}${name === undefined ? '' : ` named ${String(name)}`}`);
}
const button = (name: string | RegExp) => visibleByRole('button', name);
const click = (name: string | RegExp) => fireEvent.click(button(name));
const ready = () => waitFor(() => visibleByRole('button', '文档 · 镜头清单'));
const article = (name: string) => waitFor(() => visibleByRole('article', name));
async function readFirst() {
  const f = fixture(); f.mount(); await ready(); click('读原文'); await article('镜头清单'); return f;
}

type Fixture = ReturnType<typeof fixture>;

/** R-13：顶栏常驻「待核对」入口已按 owner 拍板下线；核对筛选与采纳/拒绝在真实 Graph 组件上继续受测。 */
function PendingReviewHarness({ f }: { f: Fixture }) {
  const [graph, setGraph] = useState<N1KnowledgeGraphPayloadV3>(f.graph() as unknown as N1KnowledgeGraphPayloadV3);
  const refresh = async () => { setGraph(await f.client.getKnowledgeGraph() as unknown as N1KnowledgeGraphPayloadV3); };
  return <Graph graph={graph} client={f.client} pending locked={false} onLock={() => {}} onSelect={() => {}} onRead={() => {}}
    onReviewed={() => { void refresh(); }} onClearPending={() => {}} view={INITIAL_GRAPH_VIEW} onViewChange={() => {}} />;
}

/** 复核提交期间 Graph 通过 onLock 锁住切页等操作（页面顶栏按钮共用 locked 状态）。 */
function ReviewLockHarness({ f }: { f: Fixture }) {
  const [locked, setLocked] = useState(false);
  return <>
    <button type="button" disabled={locked}>查阅</button>
    <Graph graph={f.graph() as unknown as N1KnowledgeGraphPayloadV3} client={f.client} pending locked={locked} onLock={setLocked}
      onSelect={() => {}} onRead={() => {}} onReviewed={() => {}} onClearPending={() => {}} view={INITIAL_GRAPH_VIEW} onViewChange={() => {}} />
  </>;
}

describe('双图谱与核对', () => {
  it('双导出同一组件，统计、切换页签与标签都来自当前数据', async () => {
    expect(NamedPage).toBe(KnowledgePage);
    const f = fixture(); f.mount(); await ready();
    expect(screen.getByText('2 篇文档 · 1 条关联')).toBeTruthy();
    expect(screen.getByText('2 条记忆 · 1 项职能')).toBeTruthy();
    click('图谱选项'); click('收起标注'); expect(button('显示标注').getAttribute('aria-pressed')).toBe('false');
    click('查阅'); await article('镜头清单'); click('双图谱'); await ready();
    expect(f.client.getKnowledgeGraph).toHaveBeenCalledTimes(1);
  });

  it('两侧独立选择图层；全景恢复原坐标', async () => {
    const f = fixture(); f.mount(); const point = await ready(); const { left, top } = point.style;
    const lens = (name: string, level: string) => fireEvent.click(visibleWithin(visibleByRole('group', name), 'button', level));
    lens('知识图谱层数', '3层'); expect(button('文档 · 镜头清单')).toBeTruthy(); expect(button('文档 · 剪辑稿')).toBeTruthy();
    expect(button('记忆 · 从近景开始')).toBeTruthy();
    lens('记忆图谱层数', '2层'); expect(screen.queryByRole('button', { name: '职能 · 混音' })).toBeNull();
    expect(button('记忆 · 核对片尾')).toBeTruthy();
    lens('知识图谱层数', '全景'); const again = await ready();
    expect([again.style.left, again.style.top]).toEqual([left, top]);
  });

  it('只联动真实双向关联，没有跨图边时不冒认原文', async () => {
    const f = fixture(); f.mount(); await ready();
    click('文档 · 剪辑稿'); expect(screen.getByText('摘自核对片尾')).toBeTruthy();
    expect(screen.getByText('约定 · 录音师')).toBeTruthy();
    click('记忆 · 从近景开始'); expect(screen.getByText('摘自镜头清单')).toBeTruthy();
    click('职能 · 混音'); expect(screen.queryByText('摘自镜头清单')).toBeNull();
    expect(screen.queryByRole('button', { name: '采纳' })).toBeNull();
  });

  it('看来历用阅读器引用，失败能重试，退出浮层保留选中项', async () => {
    const f = fixture(); f.client.getItemProvenance.mockRejectedValueOnce(new Error('offline')); f.mount(); await ready();
    click('记忆 · 核对片尾'); click('看来历'); await waitFor(() => visibleByRole('alert')); click('重试');
    expect(await screen.findByText('录音讨论：mem:k')).toBeTruthy();
    expect(f.client.getItemProvenance).toHaveBeenLastCalledWith('mem:k');
    click('关闭来历'); expect(button('记忆 · 核对片尾').getAttribute('aria-pressed')).toBe('true');
  });

  it.each([['采纳', 'approve'], ['拒绝', 'reject']])('待核对仅显示待处理项，%s后重新读取图谱', async (label, action) => {
    const f = fixture(); render(<PendingReviewHarness f={f} />); await screen.findByText('摘自剪辑稿');
    expect(screen.queryByRole('button', { name: '记忆 · 从近景开始' })).toBeNull();
    expect(screen.getByText('摘自剪辑稿')).toBeTruthy();
    expect(button('记忆 · 核对片尾')).toBeTruthy();
    await act(async () => { click(label); });
    await waitFor(() => expect(screen.getByText('没有待核对的记忆了。')).toBeTruthy());
    expect(f.client.reviewMemoryItem).toHaveBeenCalledWith({ memoryId: 'proposal:p1', action });
    expect(f.client.getKnowledgeGraph).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: '采纳' })).toBeNull();
    expect(screen.queryByText('摘自剪辑稿')).toBeNull();
  });

  it('图谱加载失败可重试，空数据不填示例', async () => {
    const f = fixture(); f.client.getKnowledgeGraph.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({
      nodes: [], edges: [], knowledgeCount: { docs: 0, links: 0 }, memoryCount: { memories: 0, skills: 0 },
    }); f.mount(); await waitFor(() => visibleByRole('alert')); click('重试');
    await screen.findByText('还没有知识文档'); expect(screen.getByText('还没有记忆或职能')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '读原文' })).toBeNull();
  });

  it('核对提交期间锁住切页重复操作，失败后保留当前对照并恢复操作', async () => {
    const f = fixture(); let reject!: (error: Error) => void;
    f.client.reviewMemoryItem.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
    render(<ReviewLockHarness f={f} />); await screen.findByText('摘自剪辑稿'); click('采纳');
    expect((button('查阅') as HTMLButtonElement).disabled).toBe(true);
    expect((button('提交中…') as HTMLButtonElement).disabled).toBe(true);
    await act(async () => reject(new Error('offline')));
    expect(screen.getByRole('alert').textContent).toContain('未提交');
    expect((button('采纳') as HTMLButtonElement).disabled).toBe(false);
    expect((button('查阅') as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByText('摘自核对片尾')).toBeTruthy();
    expect(f.client.getKnowledgeGraph).toHaveBeenCalledTimes(0);
    expect(f.client.reviewMemoryItem).toHaveBeenCalledTimes(1);
  });

  it('大图只在有限槽位内布点，查阅定位能带出未入首屏的条目', () => {
    const base = fixture().graph().nodes[0];
    const nodes = Array.from({ length: 900 }, (_, i) => ({ ...base, id: String(i), clusterKey: String(i % 11) }));
    const layout = () => positionNodes(nodes, nodes[899], 1400, 375);
    const points = layout(); expect(points).toEqual(layout());
    expect(positionNodes([...nodes].reverse(), nodes[899], 1400, 375)).toEqual(points);
    expect(points.some(p => p.node === nodes[899] && p.labelled)).toBe(true);
    expect(new Set(points.map(p => `${p.x},${p.y}`)).size).toBe(points.length);
    expect(points.length).toBeLessThan(nodes.length);
  });
});

describe('查阅与出处', () => {
  it('读原文按 readerRef 取正文，渲染标题、列表、双链并安全显示原始 HTML', async () => {
    const f = await readFirst(); expect(f.client.getReaderItem).toHaveBeenCalledWith('doc:a');
    const body = within(await article('镜头清单'));
    expect(body.getByRole('heading', { name: '顺序' })).toBeTruthy();
    expect(body.getAllByRole('listitem')).toHaveLength(2);
    expect(body.getByRole('button', { name: '剪辑稿' })).toBeTruthy();
    expect(body.getByText('<script>不会执行()</script>')).toBeTruthy();
    expect(document.querySelector('.n1k-body script')).toBeNull();
  });

  it('另见打开关联文档；只读不展示编辑，定位图谱返回对应选中节点', async () => {
    const f = await readFirst(); click('另见 剪辑稿'); await article('剪辑稿');
    expect(f.client.getReaderItem).toHaveBeenLastCalledWith('doc:b');
    expect(screen.queryByRole('button', { name: '编辑' })).toBeNull(); click('更多操作'); click('定位图谱');
    expect(button('文档 · 剪辑稿').getAttribute('aria-pressed')).toBe('true');
    expect(button('记忆 · 核对片尾').getAttribute('aria-pressed')).toBe('true');
  });

  it('目录筛选与跨库双链：记忆没有摘录、回收文档入口', async () => {
    await readFirst(); fireEvent.change(screen.getByLabelText('目录筛选'), { target: { value: '交接' } });
    await article('剪辑稿'); click('另见 核对片尾'); await article('核对片尾');
    expect(button('记忆与职能').getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByRole('button', { name: '摘录为记忆' })).toBeNull();
    expect(screen.queryByRole('button', { name: '移入回收站' })).toBeNull();
    click('知识与文档'); await article('镜头清单');
  });

  it('原文出处与原生会话使用宿主编号', async () => {
    const f = await readFirst(); expect(screen.getByText('资料/清单.md')).toBeTruthy(); click('来源会话');
    expect(f.openSession).toHaveBeenCalledExactlyOnceWith('host-44');
  });

  it('摘录提交前可改，失败保留草稿，成功只提示待核对', async () => {
    const f = await readFirst(); f.client.excerptToMemory.mockRejectedValueOnce(new Error('offline'));
    click('摘录为记忆'); const edit = visibleByRole('textbox', '摘录内容');
    fireEvent.change(edit, { target: { value: '把原声留下' } }); click('提交摘录'); await waitFor(() => visibleByRole('alert'));
    expect((edit as HTMLTextAreaElement).value).toBe('把原声留下');
    expect(screen.queryByText(/已提交记忆准入/)).toBeNull(); click('提交摘录');
    expect(await screen.findByText(/已提交记忆准入，待核对后生效/)).toBeTruthy();
    expect(f.client.excerptToMemory).toHaveBeenLastCalledWith({ sourceId: 'doc:a', text: '把原声留下' });
  });

  it('保存编辑使用完整 Markdown 与返回版本，输入斜线不会夺焦点', async () => {
    const f = await readFirst(); click('编辑'); const text = visibleByRole('textbox', '编辑正文');
    fireEvent.keyDown(text, { key: '/' }); expect(document.activeElement).toBe(text);
    fireEvent.change(text, { target: { value: '## 重排\n\n先拍空镜。' } }); click('保存');
    expect(await screen.findByText('先拍空镜。')).toBeTruthy();
    expect(f.client.updateReaderDocument).toHaveBeenCalledExactlyOnceWith('doc:a', '## 重排\n\n先拍空镜。', { version: 2, sha256: BASE_SHA });
    expect(within(await article('镜头清单')).getByText('笔记 · v3')).toBeTruthy();
    click(/镜头清单.*v3/);
    expect(within(await article('镜头清单')).getByText('先拍空镜。')).toBeTruthy();
  });

  it('第一次保存后的新版本基线用于第二次编辑，不回退旧版本', async () => {
    const f = await readFirst(); click('编辑'); let text = visibleByRole('textbox', '编辑正文');
    fireEvent.change(text, { target: { value: '第一版改动' } }); click('保存'); await screen.findByText('第一版改动');
    expect(f.client.updateReaderDocument).toHaveBeenNthCalledWith(1, 'doc:a', '第一版改动', { version: 2, sha256: BASE_SHA });
    click('编辑'); text = visibleByRole('textbox', '编辑正文');
    fireEvent.change(text, { target: { value: '第二版改动' } }); click('保存'); await screen.findByText('第二版改动');
    expect(f.client.updateReaderDocument).toHaveBeenNthCalledWith(2, 'doc:a', '第二版改动', { version: 3, sha256: NEXT_SHA });
  });

  it('保存遇 409 冲突保留编辑草稿并显示冲突提示', async () => {
    const f = await readFirst();
    f.client.updateReaderDocument.mockRejectedValueOnce(new Error('文档已被其他地方修改，请刷新后重新编辑'));
    click('编辑'); const text = visibleByRole('textbox', '编辑正文');
    fireEvent.change(text, { target: { value: '冲突里的草稿' } }); click('保存');
    expect(await screen.findByText('文档已被其他地方修改，请刷新后重新编辑')).toBeTruthy();
    expect((screen.getByLabelText('编辑正文') as HTMLTextAreaElement).value).toBe('冲突里的草稿');
    expect(f.client.updateReaderDocument).toHaveBeenCalledTimes(1);
  });

  it('编辑未保存期间切换文档会先自动保存再离开', async () => {
    const f = await readFirst(); click('编辑'); const text = visibleByRole('textbox', '编辑正文');
    fireEvent.change(text, { target: { value: '未保存草稿' } });
    const rows = document.querySelector('.n1k-rows') as HTMLElement;
    fireEvent.click(within(rows).getByRole('button', { name: /剪辑稿/ }));
    await waitFor(() => expect(f.client.updateReaderDocument).toHaveBeenCalledWith('doc:a', '未保存草稿', { version: 2, sha256: BASE_SHA }));
    await article('剪辑稿');
  });

  it('移入回收站需二次确认，完成后重新展示剩余文档', async () => {
    const f = await readFirst(); click('移入回收站'); click('取消'); expect(f.client.trashReaderItem).not.toHaveBeenCalled();
    click('移入回收站'); click('确认移入回收站'); await article('剪辑稿');
    expect(f.client.trashReaderItem).toHaveBeenCalledExactlyOnceWith('doc:a');
    expect(screen.getByText(/可从回收站恢复/)).toBeTruthy();
  });

  it('导出当前 Markdown 文件而非预览文字', async () => {
    const f = await readFirst(); const createObjectURL = vi.fn((_blob: Blob) => 'blob:doc');
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
    const save = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    click('更多操作'); click('导出'); const blob = createObjectURL.mock.calls[0][0] as Blob;
    expect(blob.type).toContain('text/markdown'); expect(blob.size).toBe(new Blob([f.items[0].bodyMarkdown]).size);
    expect(save.mock.instances[0].download).toBe('镜头清单.md');
  });

  it('斜线聚焦，搜索正文跨库匹配并覆盖旧查询', async () => {
    const f = fixture(); f.mount(); await ready(); fireEvent.keyDown(document, { key: '/' });
    const search = visibleByRole('searchbox'); expect(document.activeElement).toBe(search);
    fireEvent.change(search, { target: { value: '只是' } }); fireEvent.change(search, { target: { value: '黑场' } });
    await article('核对片尾'); expect(f.client.listReaderItems).toHaveBeenCalledExactlyOnceWith({ query: '黑场' });
    expect(button('记忆与职能 1').getAttribute('aria-pressed')).toBe('true');
  });

  it('切换条目时忽略较晚返回的旧正文', async () => {
    const f = fixture(); let late!: (item: N1ReaderItem) => void;
    f.client.getReaderItem.mockImplementationOnce(() => new Promise(resolve => { late = resolve; }));
    f.mount(); await ready(); click('读原文'); await waitFor(() => visibleByRole('button', /剪辑稿/)); click(/剪辑稿/);
    await article('剪辑稿'); await act(async () => late(f.items[0]));
    await waitFor(() => expect(screen.getByRole('article').getAttribute('aria-label')).toBe('剪辑稿'));
  });
});
