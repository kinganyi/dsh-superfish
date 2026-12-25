// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { KnowledgePage } from '../src/client/stage-n1/knowledge/index.tsx';
import type { KnowledgeApiClient, N1KnowledgeGraphPayload } from '../src/shared/stage-n1-contracts.ts';

const graph: N1KnowledgeGraphPayload = {
  knowledgeCount: { docs: 2, links: 1 },
  memoryCount: { memories: 2, skills: 1 },
  nodes: [
    { id: 'doc:1', side: 'knowledge', kind: 'doc', title: '夜航录音手记', subtitle: '文档', preview: '希望听到一点距离感。', layer: 1, clusterKey: '手记', pendingCheck: false, tags: ['声音'], readerRef: 'doc:1' },
    { id: 'doc:2', side: 'knowledge', kind: 'doc', title: '仰望的封面', subtitle: '文档', preview: '暖色落日封面。', layer: 1, clusterKey: '封面', pendingCheck: false, tags: ['封面'], readerRef: 'doc:2' },
    { id: 'memory:1', side: 'memory', kind: 'memory', title: '保留原话', subtitle: '偏好', preview: '不改写原句。', layer: 1, clusterKey: 'g1', pendingCheck: false, tags: ['偏好'], readerRef: 'mem:1' },
    { id: 'proposal:adm_1', side: 'memory', kind: 'memory', title: '摘录：夜航', subtitle: '摘录 · 待核对', preview: '先留住海风。', layer: 1, clusterKey: 'p1', pendingCheck: true, tags: ['待核对'], readerRef: 'adm:adm_1' },
  ],
  edges: [{ id: 'e1', from: 'doc:1', to: 'doc:2', kind: 'link' } as any],
} as unknown as N1KnowledgeGraphPayload;

function makeClient(overrides: Partial<KnowledgeApiClient> = {}): KnowledgeApiClient {
  return {
    getKnowledgeGraph: vi.fn(async () => graph),
    listReaderItems: vi.fn(async () => []),
    getReaderItem: vi.fn(),
    getItemProvenance: vi.fn(async () => ({ title: '来源', body: '正文' })),
    excerptToMemory: vi.fn(),
    reviewMemoryItem: vi.fn(async () => undefined),
    updateReaderDocument: vi.fn(),
    trashReaderItem: vi.fn(),
    ...overrides,
  } as unknown as KnowledgeApiClient;
}

describe('KnowledgePage real Graph mount and interaction smoke', () => {
  it('mounts real Graph with equal-ratio frame without TDZ errors and toggles pending review list', async () => {
    render(<KnowledgePage client={makeClient()} openSession={() => {}} />);
    await waitFor(() => expect(screen.getByRole('button', { name: /待核对 1/ })).toBeTruthy());
    // Non-selected independent preview nodes must not both claim pressed when no cross-side anchor
    const sea = screen.getByLabelText('双图谱');
    expect(sea.textContent).toContain('我的知识库');
    expect(sea.textContent).toContain('AI 记忆与职能');
    const frame = sea.querySelector('.n1k-art-frame') as HTMLElement | null;
    expect(frame).toBeTruthy();
    expect(frame!.style.width).not.toBe('');

    fireEvent.click(screen.getByRole('button', { name: /待核对 1/ }));
    await waitFor(() => expect(screen.getAllByText('摘录：夜航').length).toBeGreaterThan(0));
    expect(screen.getByRole('button', { name: '采纳' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '拒绝' })).toBeTruthy();

    fireEvent.click(screen.getAllByRole('button', { name: '1层' })[0]!);
    fireEvent.click(screen.getByRole('button', { name: '收起标注' }));
    expect(screen.getByRole('button', { name: /显示标注/ })).toBeTruthy();
  });
});
