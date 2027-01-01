/**
 * Pure selection / counting rules for the dual-cluster relation graph.
 *
 * The backend already enforces link integrity (`n1-knowledge-service.ts` only emits edges inside
 * one side with both endpoints present), so the client must do the same after any `maxPerSide`
 * truncation or UI filter: never draw an edge whose endpoint is missing, filtered out, or that
 * belongs to the other cluster.
 */
import type { GraphEdgeSpec, GraphNodeSpec, GraphRelationFilter, GraphSide } from "./types.ts";
import type { GraphView } from "./memoryLiveMappers.ts";

export const GRAPH_MAX_PER_SIDE = 800;
export const GRAPH_CORE_BUDGET = 120;
export const GRAPH_BUDGET_STEP = 120;
export const GRAPH_SIDES: readonly GraphSide[] = Object.freeze(["knowledge", "memory"] as const);
export const GRAPH_SIDE_NAME: Readonly<Record<GraphSide, string>> = Object.freeze({
  knowledge: "知识文档",
  memory: "AI 记忆与职能",
});

/** Narrow-screen pane layout choice (single side or stacked pair). */
export type GraphPaneLayoutMode = "knowledge" | "memory" | "both";

/** Case-insensitive quick locate over full title, short label and tags, ranked by real degree. */
export function searchGraphNodes(
  nodes: readonly GraphNodeSpec[],
  query: string,
  limit = 10,
): GraphNodeSpec[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const matched = nodes.filter((node) => {
    if (node.fullLabel.toLowerCase().includes(q) || node.label.toLowerCase().includes(q)) return true;
    return (node.tags ?? []).some((tag) => tag.toLowerCase().includes(q));
  });
  return sortGraphNodes(matched).slice(0, Math.max(1, Math.trunc(limit)));
}

export function sideOfNode(node: Pick<GraphNodeSpec, "side" | "kind">): GraphSide {
  if (node.side === "knowledge" || node.side === "memory") return node.side;
  return node.kind === "doc" || node.kind === "folder" ? "knowledge" : "memory";
}

export function matchesGraphFilter(node: GraphNodeSpec, filter: GraphRelationFilter): boolean {
  if (filter === "all") return true;
  if (filter === "memory-doc") {
    return node.kind === "memory" || node.kind === "doc" || node.kind === "folder" || node.kind === "pending";
  }
  return node.kind === "skill";
}

/** Deterministic priority: real degree first, then shallower layer, title, id. */
export function sortGraphNodes(nodes: readonly GraphNodeSpec[]): GraphNodeSpec[] {
  return [...nodes].sort(
    (a, b) =>
      (b.degree ?? 0) - (a.degree ?? 0) ||
      (a.layer ?? 1) - (b.layer ?? 1) ||
      a.fullLabel.localeCompare(b.fullLabel) ||
      a.id.localeCompare(b.id),
  );
}

export function filteredSideNodes(
  nodes: readonly GraphNodeSpec[],
  side: GraphSide,
  filter: GraphRelationFilter,
): GraphNodeSpec[] {
  return sortGraphNodes(nodes.filter((n) => sideOfNode(n) === side && matchesGraphFilter(n, filter)));
}

/**
 * Core budget per side (default 120) over the nodes the service actually returned for that side
 * and the active filter. A selected node outside the budget is kept visible by replacing the
 * last core slot, so the detail card never points at a star the user cannot see.
 */
export function selectPaneNodes(
  nodes: readonly GraphNodeSpec[],
  side: GraphSide,
  filter: GraphRelationFilter,
  budget: number,
  keepId?: string | null,
): GraphNodeSpec[] {
  const matched = filteredSideNodes(nodes, side, filter);
  const limit = Math.max(1, Math.trunc(budget));
  const shown = matched.slice(0, limit);
  if (keepId && !shown.some((n) => n.id === keepId)) {
    const kept = matched.find((n) => n.id === keepId);
    if (kept) {
      if (shown.length >= limit) shown[shown.length - 1] = kept;
      else shown.push(kept);
    }
  }
  return shown;
}

/**
 * Rendered edges for one pane: both endpoints must be real nodes, belong to this side, be inside
 * the rendered node set, and (when the service supplies `side`) agree with this pane's side.
 * Cross-side / dangling / filtered endpoints are dropped rather than drawn as ghost lines.
 */
/**
 * Every edge whose two endpoints are real returned nodes in the SAME cluster, and whose service
 * `side` (when present) agrees with them. Used for both rendering and the detail neighbour list so
 * the two can never disagree about what is a real relationship.
 */
export function verifiedGraphEdges(
  nodes: readonly GraphNodeSpec[],
  edges: readonly GraphEdgeSpec[],
): GraphEdgeSpec[] {
  const byId = new Map(nodes.map((n) => [n.id, n] as const));
  return edges.filter((edge) => {
    if (edge.from === edge.to) return false;
    const from = byId.get(edge.from);
    const to = byId.get(edge.to);
    if (!from || !to) return false;
    const fromSide = sideOfNode(from);
    if (fromSide !== sideOfNode(to)) return false;
    if (edge.side && edge.side !== fromSide) return false;
    return true;
  });
}

export function selectPaneEdges(
  nodes: readonly GraphNodeSpec[],
  edges: readonly GraphEdgeSpec[],
  side: GraphSide,
  renderedIds: ReadonlySet<string>,
): GraphEdgeSpec[] {
  const byId = new Map(nodes.map((n) => [n.id, n] as const));
  return verifiedGraphEdges(nodes, edges).filter((edge) => {
    if (!renderedIds.has(edge.from) || !renderedIds.has(edge.to)) return false;
    const from = byId.get(edge.from);
    return from !== undefined && sideOfNode(from) === side;
  });
}

export interface GraphSideTotals {
  readonly knowledge: { readonly total: number; readonly returned: number; readonly remaining: number };
  readonly memory: { readonly total: number; readonly returned: number; readonly remaining: number };
  readonly totalAll: number;
  readonly returnedAll: number;
  readonly remainingAll: number;
}

/**
 * Honest totals: "共" comes from the service `meta.total*` (full graph before `maxPerSide`), never
 * from the returned array length. "已返回" is what this client actually holds. If meta is absent
 * or inconsistent with the payload, returned counts win so the UI can never say "显示 6 / 共 5".
 */
export function graphSideTotals(view: Pick<GraphView, "nodes" | "meta">): GraphSideTotals {
  const returnedKnowledge = view.nodes.filter((n) => sideOfNode(n) === "knowledge").length;
  const returnedMemory = view.nodes.length - returnedKnowledge;
  const totalKnowledgeNodes = view.meta.present
    ? Math.max(view.meta.totalKnowledgeNodes, returnedKnowledge)
    : returnedKnowledge;
  const totalMemoryNodes = view.meta.present
    ? Math.max(view.meta.totalMemoryNodes, returnedMemory)
    : returnedMemory;
  return {
    knowledge: {
      total: totalKnowledgeNodes,
      returned: returnedKnowledge,
      remaining: Math.max(0, totalKnowledgeNodes - returnedKnowledge),
    },
    memory: {
      total: totalMemoryNodes,
      returned: returnedMemory,
      remaining: Math.max(0, totalMemoryNodes - returnedMemory),
    },
    totalAll: totalKnowledgeNodes + totalMemoryNodes,
    returnedAll: returnedKnowledge + returnedMemory,
    remainingAll: Math.max(0, totalKnowledgeNodes - returnedKnowledge) + Math.max(0, totalMemoryNodes - returnedMemory),
  };
}

export function filterCounts(
  view: Pick<GraphView, "nodes">,
  filter: GraphRelationFilter,
): { readonly knowledge: number; readonly memory: number; readonly total: number } {
  let knowledge = 0;
  let memory = 0;
  for (const node of view.nodes) {
    if (!matchesGraphFilter(node, filter)) continue;
    if (sideOfNode(node) === "knowledge") knowledge += 1;
    else memory += 1;
  }
  return { knowledge, memory, total: knowledge + memory };
}
