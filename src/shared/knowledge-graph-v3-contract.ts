/**
 * 知识记忆双图谱 v3 契约（SuperFish 3.0 / Stage N1）。
 *
 * 在 stage-n1-contracts.ts 的 N1GraphNode / N1GraphEdge / N1KnowledgeGraphPayload 之上做
 * 向后兼容的只增扩展：原字段（id/side/kind/title/subtitle/preview/layer/clusterKey/
 * pendingCheck/tags/readerRef）保持原样；新增真实层深与关系元数据。
 *
 * 层深口径（唯一口径）：
 *   distance = 0-based hop，多源 BFS 的最短跳数（可大于 2，不截断保存真实值）
 *   layer    = Math.min(3, distance + 1)   —— 种子(dist=0)是第 1 层，直接邻居是第 2 层，
 *              第 2 跳及以上统一归第 3 层（layer 最多 3，distance 才是真实跳数）。
 */

import type { N1GraphEdge, N1GraphNode, N1KnowledgeGraphPayload } from './stage-n1-contracts.ts';

/** 图谱层深：1|2|3 为累积语义（layer <= depth 的全部节点），all 为全景。 */
export type GraphDepth = 1 | 2 | 3 | 'all';

export const GRAPH_DEPTHS: readonly GraphDepth[] = [1, 2, 3, 'all'];
export const GRAPH_MAX_PER_SIDE_DEFAULT = 600;
export const GRAPH_MAX_PER_SIDE_MIN = 40;
export const GRAPH_MAX_PER_SIDE_MAX = 800;

export interface KnowledgeGraphNodeMetaV3 {
  tags?: string[];
  path?: string;
  relCount?: number;
  /** 真实来源引用字符串数组（如 doc:xxx），供跨脑来源桥线读取。 */
  sourceRefs?: string[];
}

export interface KnowledgeGraphNodeV3 extends N1GraphNode {
  /** 1-based 显示层号：layer = Math.min(3, distance + 1)。 */
  layer: 1 | 2 | 3;
  /** 0-based hop：到最近种子节点的真实最短跳数（BFS distance，不截断）。 */
  distance: number;
  /** 真实关系边上的度数（无向邻接节点数）。 */
  degree: number;
  /** 分组键（同 clusterKey 的语义化别称）。 */
  group?: string;
  /** 节点权重（默认 = degree，用于视觉大小/排序）。 */
  weight?: number;
  meta?: KnowledgeGraphNodeMetaV3;
  /** 真实来源引用字符串数组（由后端按记忆 sourceRefs 原样给出，绝不按标题猜测）。 */
  sourceRefs?: string[];
}

export interface KnowledgeGraphEdgeV3 extends N1GraphEdge {
  /** 关系类型：wikilink / supersedes / provenance / semantic / same_scope / derived_from ... */
  rel?: string;
  /** 关系权重（0..1+）。 */
  weight?: number;
  /** 弱关联（经典图虚线）。 */
  dashed?: boolean;
}

export interface KnowledgeGraphMetaV3 {
  /** 是否有任一侧因 maxPerSide 上限被截断（截断外的节点绝不伪装成 layer 1）。 */
  truncated: boolean;
  /** 全图（不受 depth/max 影响）的节点总数（含目录节点）。 */
  totalKnowledgeNodes: number;
  totalMemoryNodes: number;
  /** 本次响应实际返回的节点数。 */
  shownKnowledge: number;
  shownMemory: number;
  /** 本次返回节点的层深直方图，如 { "1": 1, "2": 44, "3": 251 }。 */
  layerHistogram?: Record<string, number>;
  knowledgeLayerHistogram?: Record<string, number>;
  memoryLayerHistogram?: Record<string, number>;
  depth?: { knowledge: GraphDepth; memory: GraphDepth };
  focus?: { knowledge: string | null; memory: string | null };
}

export interface N1KnowledgeGraphPayloadV3 extends N1KnowledgeGraphPayload {
  nodes: KnowledgeGraphNodeV3[];
  edges: KnowledgeGraphEdgeV3[];
  meta: KnowledgeGraphMetaV3;
}

/** `/n1/knowledge/graph` 的查询参数（左右两侧的 depth/focus 完全独立）。 */
export interface GraphQueryParams {
  kDepth?: GraphDepth;
  mDepth?: GraphDepth;
  kFocus?: string | null;
  mFocus?: string | null;
  maxPerSide?: number;
}

// 方便不同调用方沿用的别名（同一类型，不引入第二套语义）。
export type N1GraphNodeV3 = KnowledgeGraphNodeV3;
export type N1GraphEdgeV3 = KnowledgeGraphEdgeV3;
export type N1KnowledgeGraphMetaV3 = KnowledgeGraphMetaV3;
export type KnowledgeGraphQuery = GraphQueryParams;

export function normalizeGraphDepth(raw: unknown, fallback: GraphDepth = 'all'): GraphDepth {
  if (raw === 'all') return 'all';
  if (raw === 1 || raw === '1') return 1;
  if (raw === 2 || raw === '2') return 2;
  if (raw === 3 || raw === '3') return 3;
  return fallback;
}

export function clampGraphMaxPerSide(raw: unknown, fallback: number = GRAPH_MAX_PER_SIDE_DEFAULT): number {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(GRAPH_MAX_PER_SIDE_MIN, Math.min(GRAPH_MAX_PER_SIDE_MAX, Math.floor(n)));
}
