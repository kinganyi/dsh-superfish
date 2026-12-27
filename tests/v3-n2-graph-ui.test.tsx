// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import KnowledgePage from '../src/client/stage-n1/knowledge/index.tsx';
import { Graph, INITIAL_GRAPH_VIEW } from '../src/client/stage-n1/knowledge/Graph.tsx';
import { GraphNodeDetailModal } from '../src/client/stage-n1/knowledge/GraphNodeDetailModal.tsx';
import type { KnowledgeApiClient } from '../src/shared/stage-n1-contracts.ts';
import type { KnowledgeGraphNodeV3, N1KnowledgeGraphPayloadV3 } from '../src/shared/knowledge-graph-v3-contract.ts';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function node(over: Partial<KnowledgeGraphNodeV3> = {}): KnowledgeGraphNodeV3 {
  return {
    id: 'doc:n1', side: 'knowledge', kind: 'doc', title: '节点一', subtitle: '文档', preview: '这是一段节点摘要。',
    layer: 2, distance: 1, degree: 3, clusterKey: 'g', pendingCheck: false, tags: ['标签甲'], readerRef: 'doc:n1',
    meta: { tags: ['标签甲'], path: '资料/节点一.md', relCount: 3 }, ...over,
  };
}

describe('v3 graph node detail modal', () => {
  it('renders title/summary/layer/real hop/tags/path at >=15px and fires the 查阅原文 callback', () => {
    const onOpenReader = vi.fn();
    const onSetFocus = vi.fn();
    const onClose = vi.fn();
    const current = node();
    const neighbor = node({ id: 'doc:n2', title: '邻家节点', layer: 1, distance: 0 });
    render(<GraphNodeDetailModal open node={current} neighbors={[{ node: neighbor, edge: { id: 'e1', side: 'knowledge', from: 'doc:n1', to: 'doc:n2', rel: 'wikilink', weight: 1, dashed: false } }]}
      onClose={onClose} onOpenReader={onOpenReader} onSetFocus={onSetFocus} onOpenNeighbor={vi.fn()} />);

    const dialog = screen.getByRole('dialog');
    const title = dialog.querySelector('.n1k-gd-title') as HTMLElement;
    expect(title.textContent).toContain('节点一');
    expect(parseFloat(getComputedStyle(title).fontSize)).toBeGreaterThanOrEqual(18);
    expect(dialog.textContent).toContain('层深：第 2 层 · 真实跳数 1 跳');
    expect(dialog.textContent).toContain('标签甲');
    expect(dialog.textContent).toContain('资料/节点一.md');
    for (const el of dialog.querySelectorAll('.n1k-gd p, .n1k-gd button, .n1k-gd span')) {
      const fs = parseFloat(getComputedStyle(el).fontSize);
      expect(fs >= 15).toBe(true);
    }

    fireEvent.click(screen.getByRole('button', { name: '查阅原文' }));
    expect(onOpenReader).toHaveBeenCalledWith(current);
    fireEvent.click(screen.getByRole('button', { name: '设为聚焦中心' }));
    expect(onSetFocus).toHaveBeenCalledWith('doc:n1');
    fireEvent.click(screen.getByRole('button', { name: /邻家节点/ }));
  });

  it('shows 清除聚焦 when the node is already the focus centre', () => {
    render(<GraphNodeDetailModal open node={node()} focused onClose={() => {}} onOpenReader={() => {}} onSetFocus={() => {}} />);
    expect(screen.getByRole('button', { name: '清除聚焦' })).toBeTruthy();
  });
});

describe('v3 graph has no 20-node cap', () => {
  it('renders all 50 test nodes (25 knowledge + 25 memory) into the graph', () => {
    const nodes: KnowledgeGraphNodeV3[] = Array.from({ length: 50 }, (_, i) => node({
      id: `${i % 2 ? 'doc' : 'memory'}:n${i}`, side: i % 2 ? 'knowledge' : 'memory',
      kind: i % 2 ? 'doc' : 'memory', title: `测试节点${i}`, readerRef: `${i % 2 ? 'doc' : 'mem'}:n${i}`,
      layer: 1, distance: 0, degree: 0,
    }));
    const payload = {
      knowledgeCount: { docs: 25, links: 0 }, memoryCount: { memories: 25, skills: 0 },
      nodes, edges: [],
      meta: { truncated: false, totalKnowledgeNodes: 25, totalMemoryNodes: 25, shownKnowledge: 25, shownMemory: 25,
        layerHistogram: { '1': 50, '2': 0, '3': 0 } },
    } as N1KnowledgeGraphPayloadV3;
    const client = {} as KnowledgeApiClient;
    render(<Graph graph={payload} client={client} pending={false} locked={false} onLock={() => {}} onSelect={() => {}}
      onRead={() => {}} onReviewed={() => {}} onClearPending={() => {}}
      view={INITIAL_GRAPH_VIEW} onViewChange={() => {}} />);
    expect(document.querySelectorAll('.n1k-gnode').length).toBe(50);
    expect(screen.getByRole('button', { name: '文档 · 测试节点49' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '记忆 · 测试节点48' })).toBeTruthy();
  });

  it('shows 当前显示 X / 共 Y 个节点 when meta.truncated is true', () => {
    const payload = {
      knowledgeCount: { docs: 350, links: 10 }, memoryCount: { memories: 977, skills: 20 },
      nodes: [node()], edges: [],
      meta: { truncated: true, totalKnowledgeNodes: 350, totalMemoryNodes: 977, shownKnowledge: 1, shownMemory: 1,
        layerHistogram: { '1': 1, '2': 0, '3': 0 } },
    } as N1KnowledgeGraphPayloadV3;
    render(<Graph graph={payload} client={{} as KnowledgeApiClient} pending={false} locked={false} onLock={() => {}} onSelect={() => {}}
      onRead={() => {}} onReviewed={() => {}} onClearPending={() => {}}
      view={INITIAL_GRAPH_VIEW} onViewChange={() => {}} />);
    expect(screen.getByText(/当前显示 1 \/ 共 350 个节点/)).toBeTruthy();
    expect(screen.getByText(/当前显示 1 \/ 共 977 个节点/)).toBeTruthy();
  });
});


describe('v3 graph interaction state', () => {
  it('keeps per-side depth state after switching to 查阅 and back to 双图谱', async () => {
    const payload = {
      knowledgeCount: { docs: 2, links: 0 }, memoryCount: { memories: 0, skills: 0 },
      nodes: [
        node({ id: 'doc:a', title: '甲文档', layer: 2, distance: 1, degree: 1, readerRef: 'doc:a' }),
        node({ id: 'doc:b', title: '乙文档', layer: 1, distance: 0, degree: 1, readerRef: 'doc:b' }),
      ], edges: [],
      meta: { truncated: false, totalKnowledgeNodes: 2, totalMemoryNodes: 0, shownKnowledge: 2, shownMemory: 0, layerHistogram: { '1': 1, '2': 1, '3': 0 } },
    } as N1KnowledgeGraphPayloadV3;
    const client = {
      getKnowledgeGraph: vi.fn(async () => payload), listReaderItems: vi.fn(async () => []), getReaderItem: vi.fn(async () => { throw new Error('no'); }),
      getItemProvenance: vi.fn(), excerptToMemory: vi.fn(), reviewMemoryItem: vi.fn(), updateReaderDocument: vi.fn(), trashReaderItem: vi.fn(),
    } as unknown as KnowledgeApiClient;
    render(<KnowledgePage client={client} openSession={() => {}} />);
    const lens = await screen.findByRole('group', { name: '知识图谱层数' });
    fireEvent.click(within(lens).getByRole('button', { name: '全景' }));
    await screen.findByRole('button', { name: '文档 · 甲文档' });
    fireEvent.click(within(lens).getByRole('button', { name: '1层' }));
    expect(screen.queryByRole('button', { name: '文档 · 甲文档' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '查阅' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '双图谱' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '双图谱' }));
    await screen.findByRole('button', { name: '文档 · 乙文档' });
    expect(within(screen.getByRole('group', { name: '知识图谱层数' })).getByRole('button', { name: '1层' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('exposes 50%-300% zoom controls that change the per-side view state', async () => {
    const payload = {
      knowledgeCount: { docs: 1, links: 0 }, memoryCount: { memories: 0, skills: 0 },
      nodes: [node({ id: 'doc:z', title: '缩放节点', layer: 1, distance: 0, degree: 0 })], edges: [],
      meta: { truncated: false, totalKnowledgeNodes: 1, totalMemoryNodes: 0, shownKnowledge: 1, shownMemory: 0 },
    } as N1KnowledgeGraphPayloadV3;
    const onViewChange = vi.fn();
    render(<Graph graph={payload} client={{} as KnowledgeApiClient} pending={false} locked={false} onLock={() => {}} onSelect={() => {}}
      onRead={() => {}} onReviewed={() => {}} onClearPending={() => {}} view={INITIAL_GRAPH_VIEW} onViewChange={onViewChange} />);
    const slider = screen.getByRole('slider', { name: '我的知识库缩放比例' }) as HTMLInputElement;
    expect(slider.min).toBe('50'); expect(slider.max).toBe('300');
    fireEvent.change(slider, { target: { value: '300' } });
    expect(onViewChange).toHaveBeenCalledWith(expect.objectContaining({ knowledge: expect.objectContaining({ zoomPct: 300 }) }));
  });
});
