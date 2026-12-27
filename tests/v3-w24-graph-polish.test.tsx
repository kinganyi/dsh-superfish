// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Graph, INITIAL_GRAPH_VIEW, type GraphViewState } from '../src/client/stage-n1/knowledge/Graph.tsx';
import { knowledgeCss } from '../src/client/stage-n1/knowledge/styles.ts';
import type { KnowledgeApiClient } from '../src/shared/stage-n1-contracts.ts';
import type { KnowledgeGraphNodeV3, N1KnowledgeGraphPayloadV3 } from '../src/shared/knowledge-graph-v3-contract.ts';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function makeNode(side: 'knowledge' | 'memory', index: number): KnowledgeGraphNodeV3 {
  const layer = (index % 3) + 1 as 1 | 2 | 3;
  return {
    id: `${side}:${index}`, side, kind: side === 'knowledge' ? 'doc' : 'memory',
    title: `${side === 'knowledge' ? '知识' : '记忆'}节点${index}`, subtitle: side,
    preview: '节点摘要', layer, distance: layer - 1, degree: 200 - index,
    clusterKey: `${side}-cluster-${index % 9}`, pendingCheck: false, tags: ['图谱'],
    readerRef: `${side}:${index}`, meta: { tags: ['图谱'], path: `${side}/${index}.md`, relCount: 200 - index },
  };
}

function payload(nodeCount = 200): N1KnowledgeGraphPayloadV3 {
  const nodes = [
    ...Array.from({ length: nodeCount }, (_, index) => makeNode('knowledge', index)),
    ...Array.from({ length: nodeCount }, (_, index) => makeNode('memory', index)),
  ];
  return {
    knowledgeCount: { docs: nodeCount, links: 0 }, memoryCount: { memories: nodeCount, skills: 0 },
    nodes, edges: [],
    meta: { truncated: false, totalKnowledgeNodes: nodeCount, totalMemoryNodes: nodeCount,
      shownKnowledge: nodeCount, shownMemory: nodeCount, layerHistogram: { '1': 0, '2': 0, '3': 0 } },
  };
}

const client = {} as KnowledgeApiClient;
const renderGraph = (graph: N1KnowledgeGraphPayloadV3, view: GraphViewState, selected?: string, onRead = vi.fn()) => render(
  <Graph graph={graph} client={client} selected={selected} pending={false} locked={false}
    onLock={() => {}} onSelect={() => {}} onRead={onRead} onReviewed={() => {}} onClearPending={() => {}}
    view={view} onViewChange={() => {}} />,
);

describe('v3 W24 graph polish', () => {
  it('keeps the default layered view readable, caps panorama, and preserves focused full view', () => {
    const graph = payload();
    const allView: GraphViewState = {
      knowledge: { ...INITIAL_GRAPH_VIEW.knowledge, depth: 'all' },
      memory: { ...INITIAL_GRAPH_VIEW.memory, depth: 'all' },
    };
    const { unmount } = renderGraph(graph, allView);
    for (const side of ['knowledge', 'memory'] as const) {
      const pane = document.querySelector(`.n1k-g2pane[data-side="${side}"]`)!;
      expect(pane.querySelectorAll('[data-graph-node="1"]').length).toBeLessThanOrEqual(120);
    }
    unmount();

    renderGraph(graph, INITIAL_GRAPH_VIEW);
    for (const side of ['knowledge', 'memory'] as const) {
      const pane = document.querySelector(`.n1k-g2pane[data-side="${side}"]`)!;
      const rendered = pane.querySelectorAll('[data-graph-node="1"]').length;
      expect(rendered).toBeGreaterThan(20);
      expect(rendered).toBeLessThanOrEqual(120);
    }
    expect(document.querySelectorAll('g.n1k-dot').length).toBe(0);
    for (const g of document.querySelectorAll<SVGGElement>('g.n1k-gnode')) {
      expect(g.style.left).toBe('');
      expect(g.style.top).toBe('');
    }
    cleanup();

    const focusedView: GraphViewState = {
      ...allView,
      knowledge: { ...allView.knowledge, focusId: 'knowledge:199' },
    };
    renderGraph(graph, focusedView);
    expect(document.querySelectorAll('.n1k-g2pane[data-side="knowledge"] [data-graph-node="1"]').length).toBe(200);
  });

  it('shows more than four readable labels and keeps the active neighbourhood labelled', () => {
    const graph = payload();
    const allView: GraphViewState = {
      knowledge: { ...INITIAL_GRAPH_VIEW.knowledge, depth: 'all' },
      memory: { ...INITIAL_GRAPH_VIEW.memory, depth: 'all' },
    };
    const { unmount } = renderGraph(graph, allView);
    const labels = document.querySelectorAll('.n1k-node-labels text');
    expect(labels.length).toBeGreaterThanOrEqual(8);
    expect(labels.length).toBeLessThanOrEqual(18 * 2);
    for (const label of labels) expect(label.getAttribute('font-size')).toBe('15');
    unmount();

    renderGraph(graph, allView, 'knowledge:0');
    const activeLabels = document.querySelectorAll('.n1k-g2pane[data-side="knowledge"] .n1k-node-labels text');
    expect(activeLabels.length).toBeGreaterThan(0);
    expect(Array.from(activeLabels).some(label => label.textContent?.includes('知识节点0'))).toBe(true);
  });

  it('opens node details from the real SVG hit target and reads the original', () => {
    const graph = payload(1);
    const onRead = vi.fn();
    renderGraph(graph, INITIAL_GRAPH_VIEW, undefined, onRead);
    fireEvent.click(document.querySelector('[data-graph-node="1"]')!);
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('知识节点0');
    expect(dialog.textContent).toContain('层深：第 1 层 · 真实跳数 0 跳');
    fireEvent.click(screen.getByRole('button', { name: '查阅原文' }));
    expect(onRead).toHaveBeenCalledWith('knowledge', 'knowledge:0');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps graph chrome at or above the 15px reading floor', () => {
    expect(knowledgeCss).not.toMatch(/\.n1k-dot/);
    expect(knowledgeCss).toMatch(/\.n1k-root \.n1k-name span[^}]*font-size:15px/);
    expect(knowledgeCss).toMatch(/\.n1k-root \.n1k-lens button[^}]*font-size:15px/);
    expect(knowledgeCss).toMatch(/\.n1k-g2count\s*\{[^}]*font-size:15px/);
    expect(knowledgeCss).toMatch(/\.n1k-zoom\s*\{[^}]*font-size:15px/);
    expect(knowledgeCss).not.toMatch(/\.n1k-(?:name|lens|g2count|zoom)[^}]*font-size\s*:\s*(?:1[0-4]|[0-9])px/);
  });
});
