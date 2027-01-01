/**
 * 双图谱节点详情弹窗（N1，所有阅读文字 ≥15px）。
 * 注意：SfDialog 通过 portal 挂在 body 下（不在 .n1k-root 内），按钮样式必须自包含，
 * 不能依赖 .n1k-root 作用域类。
 */
import type { ReactNode } from 'react';
import { SfDialog } from '../../components/ui/SfDialog.tsx';
import type { KnowledgeGraphEdgeV3, KnowledgeGraphNodeV3 } from '../../../shared/knowledge-graph-v3-contract.ts';
import { cleanSummary } from './graph-text.ts';

export interface GraphNeighborEntry {
  node: KnowledgeGraphNodeV3;
  edge: KnowledgeGraphEdgeV3;
}

export interface GraphNodeDetailModalProps {
  open: boolean;
  node: KnowledgeGraphNodeV3 | null;
  neighbors?: readonly GraphNeighborEntry[];
  /** 当前这一侧是否已把该节点设为聚焦中心。 */
  focused?: boolean;
  onClose: () => void;
  onOpenReader: (node: KnowledgeGraphNodeV3) => void;
  onSetFocus: (nodeId: string | null) => void;
  onOpenNeighbor?: (nodeId: string) => void;
}

const KIND_NAME: Record<KnowledgeGraphNodeV3['kind'], string> = {
  doc: '文档', folder: '目录', memory: '记忆', skill: '职能',
};

export function GraphNodeDetailModal(props: GraphNodeDetailModalProps): ReactNode {
  const { open, node, neighbors = [], focused = false, onClose, onOpenReader, onSetFocus, onOpenNeighbor } = props;
  return (
    <SfDialog layoutKind="reader"
      open={open && Boolean(node)}
      title="节点详情"
      width={640}
      dismissOnBackdrop
      modal={false}
      panelStyle={{ maxHeight: 'min(860px, 88vh)' }}
      onClose={() => onClose()}
    >
      {node && (
        <div className="n1k-gd" style={{ display: 'grid', gap: 12, fontSize: 15, lineHeight: '24px', color: 'var(--sf-ink, var(--dsw-alias-label-primary))', fontFamily: 'var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif))' }}>
          <h3 className="n1k-gd-title" style={{ margin: 0, fontSize: 18, fontWeight: 600, lineHeight: '26px', fontFamily: 'var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif))' }}>{node.title}</h3>
          <p className="n1k-gd-summary" style={{ margin: 0, fontSize: 15, lineHeight: '24px' }}>
            {cleanSummary(node.preview, node.title) || '暂无摘要'}
          </p>
          <p className="n1k-gd-meta" style={{ margin: 0, fontSize: 15, color: 'var(--sf-ink-2, var(--dsw-alias-label-secondary, #4a5860))' }}>
            {KIND_NAME[node.kind]} · 层深：第 {node.layer} 层 · 真实跳数 {node.distance} 跳 · {node.degree} 条关联
            {node.pendingCheck ? ' · 待核对' : ''}
          </p>
          <p className="n1k-gd-tags" style={{ margin: 0, fontSize: 15 }}>
            标签：{node.tags.length ? node.tags.join('、') : '暂无标签'}
          </p>
          <p className="n1k-gd-path" style={{ margin: 0, fontSize: 15, wordBreak: 'break-all', color: 'var(--sf-ink-2, var(--dsw-alias-label-secondary, #4a5860))' }}>
            来源路径：{node.meta?.path ?? node.readerRef}
          </p>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" className="sf-btn sf-btn-primary" style={{ fontSize: 15 }}
              onClick={() => onOpenReader(node)}>查阅原文</button>
            <button type="button" className="sf-btn" style={{ fontSize: 15 }}
              onClick={() => onSetFocus(focused ? null : node.id)}>{focused ? '清除聚焦' : '设为聚焦中心'}</button>
          </div>
          <section className="n1k-gd-neighbors" aria-label="相邻节点关系" style={{ display: 'grid', gap: 8 }}>
            <strong style={{ fontSize: 16, fontWeight: 600 }}>相邻节点关系（{neighbors.length}）</strong>
            {neighbors.length === 0 && <p style={{ margin: 0, fontSize: 15 }}>暂无相邻节点</p>}
            <ul style={{ margin: 0, padding: 0, listStyle: 'none', display: 'grid', gap: 8, maxHeight: 240, overflowY: 'auto' }}>
              {neighbors.map(({ node: neighbor, edge }) => (
                <li key={`${edge.id}:${neighbor.id}`}>
                  <button type="button" className="sf-btn" style={{ fontSize: 15, width: '100%', justifyContent: 'flex-start', textAlign: 'left', whiteSpace: 'normal' }}
                    onClick={() => (onOpenNeighbor ? onOpenNeighbor(neighbor.id) : onSetFocus(neighbor.id))}>
                    {neighbor.title} · 第 {neighbor.layer} 层 · {edge.rel ?? '关联'}
                    {typeof edge.weight === 'number' ? ` · 权重 ${edge.weight}` : ''}
                    {edge.dashed ? ' · 弱关联' : ''}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        </div>
      )}
    </SfDialog>
  );
}
