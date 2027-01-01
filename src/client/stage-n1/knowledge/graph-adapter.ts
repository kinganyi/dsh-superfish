/**
 * N1 双图谱 → 经典 `BrainGraphNodeDto` / `BrainGraphEdgeDto` 的适配层。
 *
 * 经典 `src/domain/cognitive-graph.ts` 的字段：BrainGraphNode = { id, label, kind, groupKey,
 * colorTag, degree, hop, meta }；BrainGraphEdge = { id, from, to, rel, weight, dashed }。
 * 这里只做字段映射，不制造任何关系——degree/hop/rel/weight/dashed 全部来自后端 v3 契约。
 */
import type {
  BrainGraphEdge,
  BrainGraphNode,
  BrainGraphNodeKind,
  BrainGraphSide,
} from '../../../domain/cognitive-graph.ts';
import type {
  KnowledgeGraphEdgeV3,
  KnowledgeGraphNodeV3,
  N1KnowledgeGraphPayloadV3,
} from '../../../shared/knowledge-graph-v3-contract.ts';

const BRAIN_KIND: Record<KnowledgeGraphNodeV3['kind'], BrainGraphNodeKind> = {
  doc: 'vault_doc',
  folder: 'vault_doc',
  memory: 'memory',
  skill: 'function',
};

export function toBrainGraphNode(node: KnowledgeGraphNodeV3): BrainGraphNode {
  const tags = node.meta?.tags ?? node.tags ?? [];
  const degree = typeof node.degree === 'number' ? node.degree : 0;
  const hop = typeof node.distance === 'number' ? node.distance : Math.max(0, node.layer - 1);
  return {
    id: node.id,
    label: node.title,
    kind: BRAIN_KIND[node.kind] ?? 'vault_doc',
    groupKey: node.group ?? node.clusterKey,
    colorTag: tags[0] ?? node.clusterKey ?? '',
    degree,
    hop,
    meta: {
      ...(node.meta ?? {}),
      tags,
      path: node.meta?.path,
      relCount: node.meta?.relCount ?? degree,
      n1Kind: node.kind,
      layer: node.layer,
      distance: node.distance,
    },
  };
}

export function toBrainGraphEdge(edge: KnowledgeGraphEdgeV3): BrainGraphEdge {
  return {
    id: edge.id,
    from: edge.from,
    to: edge.to,
    rel: edge.rel ?? 'related',
    weight: edge.weight ?? 1,
    dashed: edge.dashed ?? false,
  };
}

export function toBrainGraphSide(side: 'knowledge' | 'memory', graph: N1KnowledgeGraphPayloadV3): BrainGraphSide {
  const nodes = graph.nodes.filter((node) => node.side === side);
  const ids = new Set(nodes.map((node) => node.id));
  const edges = graph.edges.filter((edge) => edge.side === side && ids.has(edge.from) && ids.has(edge.to));
  const tags = new Set<string>();
  for (const node of nodes) for (const tag of node.meta?.tags ?? node.tags ?? []) tags.add(tag);
  const total = side === 'knowledge' ? graph.meta?.totalKnowledgeNodes : graph.meta?.totalMemoryNodes;
  return {
    nodes: nodes.map(toBrainGraphNode),
    edges: edges.map(toBrainGraphEdge),
    availableTags: [...tags].slice(0, 40),
    depth: 'all',
    totalNodesInDb: total ?? nodes.length,
    truncated: graph.meta?.truncated ?? false,
  };
}

export function toBrainGraphSides(graph: N1KnowledgeGraphPayloadV3): { human: BrainGraphSide; ai: BrainGraphSide } {
  return { human: toBrainGraphSide('knowledge', graph), ai: toBrainGraphSide('memory', graph) };
}
