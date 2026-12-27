/**
 * 双图谱节点详情弹窗（N1，所有阅读文字 ≥15px）。
 * 注意：SfDialog 通过 portal 挂在 body 下（不在 .n1k-root 内），按钮样式必须自包含，
 * 不能依赖 .n1k-root 作用域类。
 */
import type { CSSProperties, ReactNode } from 'react';
import { SfDialog } from '../../components/ui/SfDialog.tsx';
import type { KnowledgeGraphEdgeV3, KnowledgeGraphNodeV3 } from '../../../shared/knowledge-graph-v3-contract.ts';
import { cleanSummary } from './Graph.tsx';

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

const PRIMARY_BTN: CSSProperties = {
  fontSize: 15, fontWeight: 600, lineHeight: 1.4, padding: '7px 16px', borderRadius: 6,
  background: '#0F7350', color: '#ffffff', border: '1px solid #0F7350', cursor: 'pointer',
};

const SECONDARY_BTN: CSSProperties = {
  fontSize: 15, fontWeight: 500, lineHeight: 1.4, padding: '7px 14px', borderRadius: 6,
  background: '#F2F7F5', color: '#14261F', border: '1px solid #B8CEC5', cursor: 'pointer',
};

const NEIGHBOR_BTN: CSSProperties = {
  fontSize: 15, fontWeight: 500, lineHeight: 1.45, padding: '6px 10px', borderRadius: 6,
  background: '#F7FAF9', color: '#162B22', border: '1px solid #D7E4DE', cursor: 'pointer',
  width: '100%', textAlign: 'left', justifyContent: 'flex-start', display: 'flex',
};

export function GraphNodeDetailModal(props: GraphNodeDetailModalProps): ReactNode {
  const { open, node, neighbors = [], focused = false, onClose, onOpenReader, onSetFocus, onOpenNeighbor } = props;
  return (
    <SfDialog
      open={open && Boolean(node)}
      title="节点详情"
      width={640}
      dismissOnBackdrop
      modal={false}
      panelStyle={{ maxHeight: 'min(860px,88vh)' }}
      onClose={() => onClose()}
    >
      {node && (
        <div className="n1k-gd" style={{ display: 'grid', gap: 10, fontSize: 15, lineHeight: 1.6, color: '#1B2A24' }}>
          <h3 className="n1k-gd-title" style={{ margin: 0, fontSize: 20, fontWeight: 700 }}>{node.title}</h3>
          <p className="n1k-gd-summary" style={{ margin: 0, fontSize: 15, lineHeight: 1.65 }}>
            {cleanSummary(node.preview, node.title) || '暂无摘要'}
          </p>
          <p className="n1k-gd-meta" style={{ margin: 0, fontSize: 15 }}>
            {KIND_NAME[node.kind]} · 层深：第 {node.layer} 层 · 真实跳数 {node.distance} 跳 · {node.degree} 条关联
            {node.pendingCheck ? ' · 待核对' : ''}
          </p>
          <p className="n1k-gd-tags" style={{ margin: 0, fontSize: 15 }}>
            标签：{node.tags.length ? node.tags.join('、') : '暂无标签'}
          </p>
          <p className="n1k-gd-path" style={{ margin: 0, fontSize: 15, wordBreak: 'break-all' }}>
            来源路径：{node.meta?.path ?? node.readerRef}
          </p>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            <button type="button" className="n1k-primary" style={PRIMARY_BTN}
              onClick={() => onOpenReader(node)}>查阅原文</button>
            <button type="button" style={SECONDARY_BTN}
              onClick={() => onSetFocus(focused ? null : node.id)}>{focused ? '清除聚焦' : '设为聚焦中心'}</button>
          </div>
          <section className="n1k-gd-neighbors" aria-label="相邻节点关系">
            <strong style={{ fontSize: 16 }}>相邻节点关系（{neighbors.length}）</strong>
            {neighbors.length === 0 && <p style={{ margin: 0, fontSize: 15 }}>暂无相邻节点</p>}
            <ul style={{ margin: 0, padding: 0, listStyle: 'none', display: 'grid', gap: 6, maxHeight: 240, overflowY: 'auto' }}>
              {neighbors.map(({ node: neighbor, edge }) => (
                <li key={`${edge.id}:${neighbor.id}`}>
                  <button type="button" style={NEIGHBOR_BTN}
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
