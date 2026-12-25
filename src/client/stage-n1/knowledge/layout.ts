import type { N1GraphEdge, N1GraphNode, N1KnowledgeGraphPayload } from '../../../shared/stage-n1-contracts.ts';

export type Side = N1GraphNode['side'];
export type Depth = 0 | N1GraphNode['layer'];
export type Point = { node: N1GraphNode; x: number; y: number; labelled: boolean };

export function indexGraph({ nodes, edges }: N1KnowledgeGraphPayload) {
  const byId = new Map(nodes.map(n => [n.id, n]));
  const byRef = new Map(nodes.map(n => [n.readerRef, n]));
  const peers = new Map<string, N1GraphNode[]>();
  const links: N1GraphEdge[] = [];
  for (const edge of edges) {
    const a = byId.get(edge.from) ?? byRef.get(edge.from);
    const b = byId.get(edge.to) ?? byRef.get(edge.to);
    if (!a || !b || a.id === b.id) continue;
    links.push({ ...edge, from: a.id, to: b.id });
    // Only a recorded relation permits a cross-graph comparison, never title similarity.
    if (a.side !== b.side) {
      for (const [from, to] of [[a, b], [b, a]]) {
        if (!peers.has(from.id)) peers.set(from.id, []);
        peers.get(from.id)!.push(to);
      }
    }
  }
  return { peers, links };
}

// Grid in the art's coordinate system, not in scaled font units. Each slot is a
// distinct hit target. A cluster favours one tendril and layers descend along it.
const slots = [
  [141, 41], [214, 18], [295, 35], [377, 12], [430, 52],
  [74, 105], [169, 113], [243, 86], [319, 123], [386, 97],
  [112, 174], [190, 188], [267, 164], [365, 184], [433, 150],
  [70, 250], [154, 264], [228, 235], [308, 270], [396, 251],
];

function tendril(key: string) {
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  return 80 + (hash % 348);
}

export function positionNodes(nodes: N1GraphNode[], focus: N1GraphNode | undefined, width: number, height: number) {
  const budget = width < 560 ? 8 : width < 850 ? 13 : slots.length;
  // A long run of documents or memories must not push all folders or skills
  // off the map. Keep a representative of each kind/layer, then fill the lens.
  const ordered = [...nodes].sort((a, b) => a.id.localeCompare(b.id));
  const representatives = new Map<string, N1GraphNode>();
  for (const node of ordered) {
    const key = `${node.kind}:${node.layer}`;
    if (!representatives.has(key)) representatives.set(key, node);
  }
  const sample = new Set(representatives.values());
  for (const node of ordered) {
    if (sample.size === budget) break;
    sample.add(node);
  }
  const displayed = [...sample];
  if (focus && !sample.has(focus) && nodes.includes(focus)) displayed[budget - 1] = focus;
  const free = [...slots];
  const result: Point[] = [];
  const sorted = displayed.sort((a, b) => a.clusterKey.localeCompare(b.clusterKey) || a.layer - b.layer || a.id.localeCompare(b.id));
  for (const node of sorted) {
    const tx = tendril(node.clusterKey), ty = 50 + (node.layer - 1) * 95;
    const distance = ([x, y]: number[]) => (x - tx) ** 2 + (y - ty) ** 2;
    const slot = free.reduce((best, p) => distance(p) < distance(best) ? p : best);
    free.splice(free.indexOf(slot), 1);
    result.push({ node, x: node.side === 'knowledge' ? slot[0] : 1000 - slot[0], y: slot[1], labelled: false });
  }
  // Prefer the selected caption, then only those that leave other points clear.
  const labels: { x: number; y: number }[] = [];
  const labelWidth = Math.min(170, width * .19);
  for (const point of [...result].sort((a, b) => Number(b.node === focus) - Number(a.node === focus))) {
    const x = point.x * width / 1000, y = point.y * height / 300 + 33;
    if (point.node !== focus && (labels.length >= 4 || width < 640 ||
      labels.some(p => Math.abs(p.y - y) < 35 && Math.abs(p.x - x) < labelWidth + 12) ||
      result.some(p => p !== point && Math.abs(p.y * height / 300 - y) < 25 && Math.abs(p.x * width / 1000 - x) < labelWidth / 2 + 10))) continue;
    point.labelled = true;
    labels.push({ x, y });
  }
  return result;
}
