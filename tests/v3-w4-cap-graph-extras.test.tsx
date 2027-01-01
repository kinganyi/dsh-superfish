// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Graph, INITIAL_GRAPH_VIEW, type GraphViewState } from '../src/client/stage-n1/knowledge/Graph.tsx';
import { collectSourceBridges, bridgeLineForKnowledgeCanvas, GRAPH_THEME_CSS, GRAPH_THEME_PALETTE, graphThemeStyle } from '../src/client/stage-n1/knowledge/GraphExtras.tsx';
import { SourceLayer } from '../src/client/stage-n1/knowledge/AtlasLayer.tsx';
import type { KnowledgeApiClient } from '../src/shared/stage-n1-contracts.ts';
import type { KnowledgeGraphEdgeV3, KnowledgeGraphNodeV3, N1KnowledgeGraphPayloadV3 } from '../src/shared/knowledge-graph-v3-contract.ts';

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function makeNode(side: 'knowledge' | 'memory', index: number): KnowledgeGraphNodeV3 {
  return {
    id: `${side}:${index}`, side, kind: side === 'knowledge' ? 'doc' : 'memory',
    title: `${side === 'knowledge' ? '知识' : '记忆'}节点${index}`, subtitle: side,
    preview: '节点摘要', layer: 1, distance: 0, degree: 0,
    clusterKey: `${side}-cluster-${index}`, pendingCheck: false, tags: ['图谱'],
    readerRef: `${side === 'knowledge' ? 'doc' : 'mem'}:${index}`,
    meta: { tags: ['图谱'], path: `${side}/${index}.md`, relCount: 0 },
  };
}

function payload(nodes: KnowledgeGraphNodeV3[] = [], edges: KnowledgeGraphEdgeV3[] = []): N1KnowledgeGraphPayloadV3 {
  const knowledge = nodes.filter(node => node.side === 'knowledge').length;
  const memory = nodes.filter(node => node.side === 'memory').length;
  return {
    knowledgeCount: { docs: knowledge, links: 0 }, memoryCount: { memories: memory, skills: 0 },
    nodes, edges,
    meta: { truncated: false, totalKnowledgeNodes: knowledge, totalMemoryNodes: memory,
      shownKnowledge: knowledge, shownMemory: memory, layerHistogram: { '1': nodes.length, '2': 0, '3': 0 } },
  };
}

type RenderOpts = {
  view?: GraphViewState;
  onReviewed?: (message: string) => void;
  onOpenScribe?: () => void;
  onStartEvolveMemory?: () => void;
};

function renderGraph(graph: N1KnowledgeGraphPayloadV3, opts: RenderOpts = {}) {
  return render(
    <Graph graph={graph} client={{} as KnowledgeApiClient} pending={false} locked={false}
      onLock={() => {}} onSelect={() => {}} onRead={() => {}} onReviewed={opts.onReviewed ?? (() => {})}
      onClearPending={() => {}} view={opts.view ?? INITIAL_GRAPH_VIEW} onViewChange={() => {}}
      onOpenScribe={opts.onOpenScribe} onStartEvolveMemory={opts.onStartEvolveMemory} />,
  );
}

describe('W4 graph extras — data-sf-cap marks and reading floor', () => {
  it('non-empty graph exposes the live M32 mark once on a real button at >=15px and never renders the retired M09 mark; empty graph exposes M10 the same way', () => {
    const nonEmpty = payload([makeNode('knowledge', 0), makeNode('memory', 0)]);
    const { unmount } = renderGraph(nonEmpty);
    for (const id of ['library.m32.dual-theme']) {
      const matches = document.querySelectorAll(`[data-sf-cap="${id}"]`);
      expect(matches.length).toBe(1);
      const element = matches[0] as HTMLElement;
      expect(element.tagName).toBe('BUTTON');
      expect(parseFloat(element.style.fontSize)).toBeGreaterThanOrEqual(15);
    }
    // owner 2026-12-28 拍板（IN-029）：来源桥线入口已下线，DOM 不得再挂退役能力属性。
    expect(document.querySelectorAll('[data-sf-cap="library.m09.source-bridges"]').length).toBe(0);
    unmount();

    renderGraph(payload([]));
    const m10 = document.querySelectorAll('[data-sf-cap="library.m10.empty-first-wave"]');
    expect(m10.length).toBe(1);
    expect((m10[0] as HTMLElement).tagName).toBe('BUTTON');
    expect(parseFloat((m10[0] as HTMLElement).style.fontSize)).toBeGreaterThanOrEqual(15);
  });

  it('writes each live Graph data-sf-cap literal exactly once and leaves the retired M09 literal absent', () => {
    const source = [
      readFileSync(resolve(process.cwd(), 'src/client/stage-n1/knowledge/Graph.tsx'), 'utf8'),
      readFileSync(resolve(process.cwd(), 'src/client/stage-n1/knowledge/GraphExtras.tsx'), 'utf8'),
    ].join('\n');
    for (const id of ['library.m10.empty-first-wave', 'library.m32.dual-theme']) {
      expect(source.split(`data-sf-cap="${id}"`).length - 1).toBe(1);
    }
    expect(source).not.toContain('library.m09.source-bridges');
  });
});

describe('M09 source bridges', () => {
  it('collects only real cross-side edges, normalises orientation, and ignores same-side / dangling duplicates', () => {
    const k0 = makeNode('knowledge', 0);
    const k1 = makeNode('knowledge', 1);
    const m0 = makeNode('memory', 0);
    const edges = [
      { id: 'bridge-1', side: 'knowledge', from: k0.id, to: m0.id, rel: 'provenance', weight: 0.8, dashed: true },
      { id: 'same-side', side: 'knowledge', from: k0.id, to: k1.id, rel: 'wikilink' },
      { id: 'dangling', side: 'knowledge', from: k0.id, to: 'memory:missing', rel: 'provenance' },
      { id: 'bridge-dupe', side: 'memory', from: m0.readerRef, to: k0.readerRef, rel: 'provenance' },
    ] as KnowledgeGraphEdgeV3[];
    const found = collectSourceBridges([k0, k1, m0], edges);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ id: 'bridge-1', knowledgeId: k0.id, memoryId: m0.id, rel: 'provenance' });
    expect(collectSourceBridges([k0, k1, m0], [])).toEqual([]);
  });

  it('reads an optional node-level sourceRefs pointer as a real cross-side relation only', () => {
    const k0 = makeNode('knowledge', 0);
    const m0 = makeNode('memory', 0);
    const withRef = { ...m0, sourceRefs: [k0.id] } as KnowledgeGraphNodeV3;
    const found = collectSourceBridges([k0, withRef], []);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ knowledgeId: k0.id, memoryId: m0.id });
  });

  it('graph options dropdown no longer offers 来源桥线 while theme and label switches stay, and no bridge lines or notices render', () => {
    const { container } = renderGraph(payload([makeNode('knowledge', 0), makeNode('memory', 0)]));
    // 现行图谱把主题/标注收在「图谱选项」浮层内（Graph.tsx tuning 初值 false）；来源桥线入口已下线。
    fireEvent.click(screen.getByRole('button', { name: '图谱选项' }));
    expect(screen.queryByRole('button', { name: '来源桥线' })).toBeNull();
    const setup = container.querySelector('.map-setup') as HTMLElement;
    expect(Array.from(setup.querySelectorAll('button')).map(button => button.textContent)).toEqual(['主题：星潮', '收起标注']);
    expect(setup.querySelectorAll('[data-sf-cap]').length).toBe(1);
    expect(setup.querySelector('[data-sf-cap="library.m09.source-bridges"]')).toBeNull();
    expect(container.querySelectorAll('.n1k-bridge-line').length).toBe(0);
    expect(screen.queryByText('当前图谱范围暂无跨侧来源关联数据')).toBeNull();
    expect(screen.queryByText(/跨侧来源/)).toBeNull();
  });

  it('retired UI never draws bridge lines from real cross-side edge data; SourceLayer itself stays reusable', () => {
    const k0 = makeNode('knowledge', 0);
    const m0 = makeNode('memory', 0);
    const edge: KnowledgeGraphEdgeV3 = { id: 'bridge-real', side: 'knowledge', from: k0.id, to: m0.id, rel: 'provenance' };
    const { container, unmount } = renderGraph(payload([k0, m0], [edge]));
    fireEvent.click(screen.getByRole('button', { name: '图谱选项' }));
    expect(screen.queryByRole('button', { name: '来源桥线' })).toBeNull();
    expect(container.querySelectorAll('.n1k-bridge-line').length).toBe(0);
    unmount();

    const bridges = collectSourceBridges([k0, m0], [edge]);
    expect(bridges).toHaveLength(1);
    const layer = render(<SourceLayer bridges={bridges} />);
    const lines = layer.container.querySelectorAll('.n1k-bridge-line');
    expect(lines.length).toBe(1);
    const line = lines[0] as SVGLineElement;
    expect(line.getAttribute('stroke-dasharray')).toBe('4 4');
    expect(line.getAttribute('stroke-width')).toBe('1');
    expect(line.getAttribute('opacity')).toBe('0.45');
    expect(line.closest('[data-bridge-layer]')?.getAttribute('pointer-events')).toBe('none');
  });

  it('bridge geometry uses both panes view transforms so zoom/pan keeps the line on the nodes', () => {
    const bridge = { id: 'b', fromId: 'knowledge:0', toId: 'memory:0', knowledgeId: 'knowledge:0', memoryId: 'memory:0', rel: 'provenance' };
    const points = new Map([['knowledge:0', { x: 100, y: 200 }], ['memory:0', { x: 300, y: 150 }]]);
    const base = { zoomPct: 100, pan: { x: 0, y: 0 } };
    const line = bridgeLineForKnowledgeCanvas(bridge, points, base, base)!;
    expect(line.x1).toBe(100);
    expect(line.y1).toBe(200);
    expect(line.x2).toBe(860);
    expect(line.y2).toBe(150);
    const zoomed = bridgeLineForKnowledgeCanvas(bridge, points, { zoomPct: 200, pan: { x: 0, y: 0 } }, { zoomPct: 200, pan: { x: 0, y: 0 } })!;
    expect(zoomed.x1).toBe(100);
    expect(zoomed.x2).not.toBe(line.x2);
  });
});

describe('M10 empty first-wave guide', () => {
  it('shows both left buttons and the right button when both sides are empty', () => {
    renderGraph(payload([]));
    expect(screen.getByRole('button', { name: '导入文档' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '写第一篇笔记' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '从对话提炼记忆' })).toBeTruthy();
  });

  it('calls onOpenScribe when supplied and dispatches sf-open-scribe as the fallback', () => {
    const onOpenScribe = vi.fn();
    const { unmount } = renderGraph(payload([]), { onOpenScribe });
    fireEvent.click(screen.getByRole('button', { name: '写第一篇笔记' }));
    expect(onOpenScribe).toHaveBeenCalledTimes(1);
    unmount();

    const listener = vi.fn();
    window.addEventListener('sf-open-scribe', listener);
    try {
      renderGraph(payload([]));
      fireEvent.click(screen.getByRole('button', { name: '写第一篇笔记' }));
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('sf-open-scribe', listener);
    }
  });

  it('calls onStartEvolveMemory when supplied and dispatches sf-evolve-memory-from-dialog as the fallback', () => {
    const onStartEvolveMemory = vi.fn();
    const { unmount } = renderGraph(payload([]), { onStartEvolveMemory });
    fireEvent.click(screen.getByRole('button', { name: '从对话提炼记忆' }));
    expect(onStartEvolveMemory).toHaveBeenCalledTimes(1);
    unmount();

    const listener = vi.fn();
    window.addEventListener('sf-evolve-memory-from-dialog', listener);
    try {
      renderGraph(payload([]));
      fireEvent.click(screen.getByRole('button', { name: '从对话提炼记忆' }));
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('sf-evolve-memory-from-dialog', listener);
    }
  });

  it('opens 导入 Markdown 文档 dialog, posts to /superfish/api/vault/ingest with exact params, then confirms', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ ok: true, data: {} }) }));
    vi.stubGlobal('fetch', fetchMock);
    const onReviewed = vi.fn();
    renderGraph(payload([]), { onReviewed });

    fireEvent.click(screen.getByRole('button', { name: '导入文档' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByText('导入 Markdown 文档')).toBeTruthy();
    const nameInput = screen.getByLabelText('文件名（含 .md）') as HTMLInputElement;
    expect(nameInput.value.endsWith('.md')).toBe(true);
    fireEvent.change(nameInput, { target: { value: '新文档.md' } });
    fireEvent.change(screen.getByLabelText('正文 Markdown'), { target: { value: '# 第一篇\n正文' } });
    fireEvent.click(screen.getByRole('button', { name: '确认导入' }));

    const businessCalls = () => fetchMock.mock.calls.filter(([u]) => !String(u).includes("/loading-tips"));
    await waitFor(() => expect(businessCalls()).toHaveLength(1));
    const [url, init] = businessCalls()[0] as unknown as [string, RequestInit];
    expect(url).toBe('/superfish/api/vault/ingest');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
    expect(JSON.parse(String(init.body))).toEqual({
      sourceKind: 'markdown', sourceLabel: '图谱导入文档',
      strictConflictCheck: true, overwriteExisting: false,
      files: [{ relPath: '新文档.md', content: '# 第一篇\n正文', aiVisible: true }],
    });
    await waitFor(() => expect(onReviewed).toHaveBeenCalledWith('已导入文档'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByText('已导入')).toBeTruthy();
  });

  it('does not fake success when the ingest response is not ok: role=alert, dialog stays, no onReviewed', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ ok: false, error: { message: '磁盘写入失败' } }) }));
    vi.stubGlobal('fetch', fetchMock);
    const onReviewed = vi.fn();
    renderGraph(payload([]), { onReviewed });
    fireEvent.click(screen.getByRole('button', { name: '导入文档' }));
    fireEvent.change(screen.getByLabelText('正文 Markdown'), { target: { value: '正文' } });
    fireEvent.click(screen.getByRole('button', { name: '确认导入' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('磁盘写入失败');
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(onReviewed).not.toHaveBeenCalled();
    expect(screen.queryByText('已导入')).toBeNull();
  });
});

describe('M32 dual-theme skin', () => {
  it('defaults to paper and really switches the root class, CSS vars, background colour and contour stroke to abyss', () => {
    const { container } = renderGraph(payload([makeNode('knowledge', 0), makeNode('memory', 0)]));
    const root = container.querySelector('.n1k-graph') as HTMLElement;
    expect(root.classList.contains('n1k-paper')).toBe(true);
    expect(root.classList.contains('n1k-abyss')).toBe(false);
    // R-48：星潮是明示例外艺术舞台，固定浅色底不随外层亮/暗或 --atelier-base 漂移。
    expect(root.style.getPropertyValue('--n1k-g-bg')).toBe(GRAPH_THEME_PALETTE.paper.background);
    expect(root.style.getPropertyValue('--n1k-g-bg')).toBe('#F3F7FF');
    expect(root.getAttribute('style')).not.toMatch(/--(?:sf|atelier)-/);
    expect(root.style.getPropertyValue('--n1k-g-ink')).toBe(GRAPH_THEME_PALETTE.paper.text);
    expect(document.querySelectorAll('.n1k-contour-path').length).toBeGreaterThanOrEqual(3);
    expect(document.querySelector('.n1k-contour-path')?.getAttribute('stroke')).toBe('#7FA3E8');
    expect(Array.from(document.querySelectorAll('style')).some(style => style.textContent?.includes('.n1k-abyss'))).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: '图谱选项' }));
    const toggle = screen.getByRole('button', { name: '主题：星潮' });
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(toggle);
    expect(toggle.textContent).toBe('主题：深海');
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(root.classList.contains('n1k-abyss')).toBe(true);
    expect(root.style.getPropertyValue('--n1k-g-bg')).toBe(GRAPH_THEME_PALETTE.abyss.background);
    expect(root.style.getPropertyValue('--n1k-g-bg')).toBe('#0B1326');
    expect(root.style.getPropertyValue('--n1k-g-ink')).toBe(GRAPH_THEME_PALETTE.abyss.text);
    expect(document.querySelector('.n1k-contour-path')?.getAttribute('stroke')).toBe('#5BA0FF');
    expect(document.querySelector('.n1k-gsvg-bg')).toBeTruthy();
  });

  it('R-48 fixed graph boards never override outer --sf-* and in-canvas pressed buttons keep fixed readable colors', () => {
    for (const theme of ['paper', 'abyss'] as const) {
      const keys = Object.keys(graphThemeStyle(theme));
      expect(keys.filter(key => key.startsWith('--sf-') || key.startsWith('--atelier-'))).toEqual([]);
    }
    expect(GRAPH_THEME_PALETTE.paper.background).toBe('#F3F7FF');
    const pressedRule = GRAPH_THEME_CSS.match(/\.n1k-graph \.n1k-graphtools button\[aria-pressed=true\],[^{]*\{([^}]+)\}/)?.[1] ?? '';
    expect(pressedRule).toContain('background:#ffffff');
    expect(pressedRule).toContain('color:#101b33');
    expect(pressedRule).not.toContain('--sf-');
  });
});
