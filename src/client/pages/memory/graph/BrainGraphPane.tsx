/**
 * Single-Hemisphere Interactive SVG Knowledge Graph Pane (`src/client/pages/memory/graph/BrainGraphPane.tsx`).
 *
 * Pure zero-dependency React + SVG deterministic concentric-ring layout:
 *  - Depth selector (`SfSelect`: 1 跳 / 2 跳 / 3 跳 / 全图) controls server-side hop breadth.
 *  - Visual zoom (`50% ~ 200%` slider / `-` / `+` / `重置`) + drag pan is strictly orthogonal to depth.
 *  - Deterministic concentric-ring + cluster-angle coordinates (zero random jitter).
 *  - Solid factual edges vs dashed weak structural edges (`edge.dashed === true`).
 *  - Tag filter chips, node selection neighbor highlighting, "设为聚焦中心" & "查看两跳溯源".
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import type {
  BrainGraphDepth,
  BrainGraphEdgeDto,
  BrainGraphNodeDto,
  BrainGraphNodeKind,
  BrainGraphSideDto,
} from "../../../api.ts";
import { Blank, Pending } from "../AtlasUI.tsx";
import { SfSelect, type SfSelectOption } from "../../../components/SfSelect.tsx";
import { BRAIN_DEPTH_OPTIONS, labelGraphEdgeRel } from "../../../i18n-labels.ts";
import { isImeComposing } from "../../../utils/keyboard.ts";

const VIEW_W = 560;
const VIEW_H = 380;
const CENTER_X = VIEW_W / 2;
const CENTER_Y = VIEW_H / 2;

const ZOOM_MIN = 50;
const ZOOM_MAX = 200;
const ZOOM_STEP = 15;

/**
 * Module-level collator: the layout sorts up to 120 nodes and used to construct
 * a fresh `zh-Hans-CN` collator inside every single comparison.
 */
const ZH_COLLATOR = new Intl.Collator("zh-Hans-CN");

/** Single source of truth for the pan/zoom transform string. */
function graphTransform(pan: { readonly x: number; readonly y: number }, scale: number): string {
  return `translate(${CENTER_X}, ${CENTER_Y}) scale(${scale}) translate(${-CENTER_X + pan.x}, ${-CENTER_Y + pan.y})`;
}

/** Deterministic accessible palette compatible with both Light & Dark surfaces (no CSS colour-mixing functions). */
const TAG_PALETTE: ReadonlyArray<{
  readonly fill: string;
  readonly stroke: string;
}> = [
  {fill:"#4fb8c6",stroke:"#248694"}, {fill:"#42b89c",stroke:"#21836d"},
  {fill:"#ebaf60",stroke:"#b0793c"}, {fill:"#769ed6",stroke:"#456ba2"},
  {fill:"#8a91d7",stroke:"#6167ad"}, {fill:"#d68973",stroke:"#965545"},
];

const NODE_KIND_ZH: Readonly<Record<BrainGraphNodeKind, string>> = {
  vault_doc: "知识库文档",
  function: "职能模块",
  memory: "结构化记忆",
};

const DEPTH_SELECT_OPTIONS: readonly SfSelectOption<string>[] = BRAIN_DEPTH_OPTIONS.map((o) => ({
  value: o.value,
  label: o.label,
  hint: o.hint,
}));

function hashString(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function colorForTag(tag: string): (typeof TAG_PALETTE)[number] {
  const key = tag.trim().toLowerCase() || "default";
  return TAG_PALETTE[hashString(key) % TAG_PALETTE.length]!;
}

function depthToString(depth: BrainGraphDepth): string {
  return String(depth);
}

function stringToDepth(raw: string): BrainGraphDepth {
  if (raw === "all") return "all";
  if (raw === "2") return 2;
  if (raw === "3") return 3;
  return 1;
}

interface PositionedNode {
  readonly node: BrainGraphNodeDto;
  readonly x: number;
  readonly y: number;
  readonly r: number;
  readonly palette: (typeof TAG_PALETTE)[number];
}

/** An edge with its arrow-trimmed `(x1, y1) → (x2, y2)` geometry pre-computed. */
interface PositionedEdge {
  readonly edge: BrainGraphEdgeDto;
  readonly fromLabel: string;
  readonly toLabel: string;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
}

function computeDeterministicLayout(
  nodes: readonly BrainGraphNodeDto[],
  focusId: string | null,
): {
  readonly positioned: readonly PositionedNode[];
  readonly byId: ReadonlyMap<string, PositionedNode>;
} {
  if (nodes.length === 0) {
    return { positioned: [], byId: new Map() };
  }

  const buckets = new Map<number, BrainGraphNodeDto[]>();
  for (const n of nodes) {
    const ring = n.id === focusId ? 0 : Math.max(0, Math.min(3, Math.trunc(n.hop)));
    const arr = buckets.get(ring) ?? [];
    arr.push(n);
    buckets.set(ring, arr);
  }

  const sortCluster = (list: BrainGraphNodeDto[]): BrainGraphNodeDto[] =>
    [...list].sort((a, b) => {
      const g = ZH_COLLATOR.compare(a.groupKey, b.groupKey);
      if (g !== 0) return g;
      const c = ZH_COLLATOR.compare(a.colorTag, b.colorTag);
      if (c !== 0) return c;
      if (b.degree !== a.degree) return b.degree - a.degree;
      return a.id.localeCompare(b.id);
    });

  const positioned: PositionedNode[] = [];
  const byId = new Map<string, PositionedNode>();

  const ringBaseRadii: Readonly<Record<number, number>> = {
    0: 0,
    1: 96,
    2: 148,
    3: 174,
  };

  // Dense data often returns 100+ nodes in one hop. Distribute those across
  // ellipses in hop order, reserving the centre for the chosen anchor.
  if (nodes.length > 28) {
    const ordered = [...buckets.keys()].sort((a, b) => a - b)
      .flatMap((hop) => sortCluster(buckets.get(hop) ?? []));
    const centre = ordered.findIndex((n) => n.id === focusId);
    if (centre >= 0) ordered.unshift(...ordered.splice(centre, 1));
    const numRings = nodes.length > 78 ? 5 : nodes.length > 48 ? 4 : 3;
    let start = 0;
    for (let k = 0; k <= numRings; k += 1) {
      const end = 1 + Math.round((nodes.length - 1) * k * (k + 1) / (numRings * (numRings + 1)));
      const count = end - start;
      for (let offset = 0; offset < count; offset += 1) {
        const node = ordered[start + offset]!;
        const angle = (k * .41) + (2 * Math.PI * offset / count);
        const item = {
          node, x: CENTER_X + Math.cos(angle) * (k / numRings) * 240,
          y: CENTER_Y + Math.sin(angle) * (k / numRings) * 163,
          r: k === 0 ? 12 : Math.min(9, 5 + Math.sqrt(node.degree)),
          palette: colorForTag(node.colorTag || node.groupKey || node.kind),
        };
        positioned.push(item);
        byId.set(node.id, item);
      }
      start = end;
    }
    return {positioned, byId};
  }
  const rings = [...buckets.keys()].sort((a, b) => a - b);
  for (const ring of rings) {
    const sorted = sortCluster(buckets.get(ring) ?? []);
    const count = sorted.length;
    if (count === 0) continue;

    if (ring === 0 && count === 1) {
      const n = sorted[0]!;
      const r = Math.min(18, Math.max(8, 7.5 + Math.sqrt(Math.max(0, n.degree)) * 2.4));
      const item: PositionedNode = {
        node: n,
        x: CENTER_X,
        y: CENTER_Y,
        r,
        palette: colorForTag(n.colorTag || n.groupKey || n.kind),
      };
      positioned.push(item);
      byId.set(n.id, item);
      continue;
    }

    const baseR =
      ring === 0
        ? Math.min(54, 22 + count * 4.5)
        : ringBaseRadii[ring] ?? 174;
    // Slight angular offset per ring prevents spokes from stacking directly on top of each other.
    const angleOffset = -Math.PI / 2 + ring * 0.42;
    const staggerStep = count > 16 ? 18 : count > 10 ? 11 : 0;

    for (let i = 0; i < count; i += 1) {
      const n = sorted[i]!;
      const angle = angleOffset + (i / count) * Math.PI * 2;
      const radialDelta = staggerStep > 0 ? ((i % 2 === 0 ? -0.5 : 0.5) * staggerStep) : 0;
      const rx = Math.max(24, (baseR + radialDelta) * 1.24);
      const ry = Math.max(22, (baseR + radialDelta) * 0.92);
      const x = CENTER_X + Math.cos(angle) * rx;
      const y = CENTER_Y + Math.sin(angle) * ry;
      const r = Math.min(16, Math.max(6, 5.8 + Math.sqrt(Math.max(0, n.degree)) * 2.2));
      const item: PositionedNode = {
        node: n,
        x,
        y,
        r,
        palette: colorForTag(n.colorTag || n.groupKey || n.kind),
      };
      positioned.push(item);
      byId.set(n.id, item);
    }
  }

  return { positioned, byId };
}

function nodeMatchesTag(node: BrainGraphNodeDto, activeTag: string): boolean {
  if (!activeTag) return true;
  if (node.colorTag === activeTag || node.groupKey === activeTag) return true;
  const metaTags = node.meta?.tags;
  if (Array.isArray(metaTags) && metaTags.some((t) => String(t) === activeTag)) {
    return true;
  }
  return false;
}

function truncateLabel(text: string, maxChars: number): string {
  const clean = text.trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1))}…`;
}

export interface BrainGraphPaneProps {
  readonly sideKey: "human" | "ai";
  readonly title: string;
  readonly subtitle: string;
  readonly side: BrainGraphSideDto | null;
  readonly depth: BrainGraphDepth;
  readonly focusId: string | null;
  readonly loading: boolean;
  readonly onDepthChange: (nextDepth: BrainGraphDepth) => void;
  readonly onFocusChange: (nextFocusId: string | null) => void;
  readonly onOpenProvenance: (kind: string, id: string) => void;
}

export function BrainGraphPane(props: BrainGraphPaneProps): ReactNode {
  const { side, sideKey, depth, focusId, loading } = props;

  // Strictly orthogonal to depth: zoom & pan never refetch backend data
  const [zoomPct, setZoomPct] = useState<number>(100);
  const [pan, setPan] = useState<{ readonly x: number; readonly y: number }>({ x: 0, y: 0 });
  const [tag, setActiveTag] = useState<string>("");
  const [hovered, setHovered] = useState("");
  const [selectedNodeId, setSelectedNodeId] = useState<string>("");

  const dragOriginRef = useRef<{
    readonly startX: number;
    readonly startY: number;
    readonly basePanX: number;
    readonly basePanY: number;
  } | null>(null);
  const [dragging, setDragging] = useState<boolean>(false);
  /** SVG group whose `transform` is written directly during a drag (zero React work). */
  const gRef = useRef<SVGGElement | null>(null);
  /** Live pan while dragging; `null` when the state value is authoritative. */
  const livePanRef = useRef<{ readonly x: number; readonly y: number } | null>(null);

  const nodes = side?.nodes ?? [];
  const edges = side?.edges ?? [];
  const availableTags = side?.availableTags ?? [];

  const activeTag = availableTags.includes(tag) ? tag : "";
  const layout = useMemo(
    () => computeDeterministicLayout(nodes, focusId),
    [nodes, focusId],
  );

  /**
   * Every edge's trimmed geometry is computed once per (edges, layout) pair.
   * It used to be recomputed inside JSX on every single render — including every
   * mouse-move of a pan gesture, which is what made dragging drop frames.
   */
  const positionedEdges = useMemo<readonly PositionedEdge[]>(() => {
    const out: PositionedEdge[] = [];
    for (const edge of edges) {
      const a = layout.byId.get(edge.from);
      const b = layout.byId.get(edge.to);
      if (!a || !b) continue;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const dist = Math.hypot(dx, dy) || 1;
      const ux = dx / dist;
      const uy = dy / dist;
      out.push({
        edge,
        fromLabel: a.node.label,
        toLabel: b.node.label,
        x1: a.x + ux * (a.r + 1.5),
        y1: a.y + uy * (a.r + 1.5),
        x2: b.x - ux * (b.r + 4.5),
        y2: b.y - uy * (b.r + 4.5),
      });
    }
    return out;
  }, [edges, layout.byId]);

  // Keep selected node valid whenever graph side reloads
  const effectiveSelectedId = useMemo(() => {
    if (selectedNodeId && layout.byId.has(selectedNodeId)) return selectedNodeId;
    if (focusId && layout.byId.has(focusId)) return focusId;
    return "";
  }, [focusId, layout.byId, selectedNodeId]);

  const selectedNode = effectiveSelectedId ? (layout.byId.get(effectiveSelectedId)?.node ?? null) : null;

  const { neighborIds, incidentEdges } = useMemo(() => {
    const neighbors = new Set<string>();
    const incident: BrainGraphEdgeDto[] = [];
    if (!effectiveSelectedId) return { neighborIds: neighbors, incidentEdges: incident };
    neighbors.add(effectiveSelectedId);
    for (const e of edges) {
      if (e.from === effectiveSelectedId || e.to === effectiveSelectedId) {
        incident.push(e);
        neighbors.add(e.from);
        neighbors.add(e.to);
      }
    }
    return { neighborIds: neighbors, incidentEdges: incident };
  }, [edges, effectiveSelectedId]);

  const matchingTagIds = useMemo(() => {
    if (!activeTag) return null;
    const set = new Set<string>();
    for (const n of nodes) {
      if (nodeMatchesTag(n, activeTag)) set.add(n.id);
    }
    return set;
  }, [activeTag, nodes]);

  const zoomScale = zoomPct / 100;
  const markerSolidId = `sf-arrow-solid-${sideKey}`;
  const markerDashedId = `sf-arrow-dashed-${sideKey}`;
  const markerActiveId = `sf-arrow-active-${sideKey}`;

  const writeTransform = useCallback((nextPan: { readonly x: number; readonly y: number }, scale: number): void => {
    const g = gRef.current;
    if (!g) return;
    g.setAttribute("transform", graphTransform(nextPan, scale));
  }, []);

  // Authoritative pan / zoom → DOM (also re-applies when the graph first mounts).
  useEffect(() => {
    writeTransform(livePanRef.current ?? pan, zoomScale);
  }, [layout.positioned.length, pan, writeTransform, zoomScale]);

  const attachGraphGroup = useCallback(
    (el: SVGGElement | null): void => {
      gRef.current = el;
      if (el) el.setAttribute("transform", graphTransform(livePanRef.current ?? pan, zoomScale));
    },
    [pan, zoomScale],
  );

  const handleResetView = (): void => {
    setZoomPct(100);
    setPan({ x: 0, y: 0 });
  };

  const handleSvgMouseDown = (e: ReactPointerEvent<SVGSVGElement>): void => {
    if (e.button !== 0) return;
    // Ignore drag when clicking directly on an interactive node button group
    const target = e.target as Element | null;
    if (target?.closest("[data-graph-node='1']")) return;
    if (!e.isPrimary) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragOriginRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      basePanX: pan.x,
      basePanY: pan.y,
    };
    livePanRef.current = pan;
    setDragging(true);
  };

  const handleSvgMouseMove = (e: ReactPointerEvent<SVGSVGElement>): void => {
    const origin = dragOriginRef.current;
    if (!origin || !e.isPrimary) return;
    const matrix = e.currentTarget.getScreenCTM();
    const dx = (e.clientX - origin.startX) / (zoomScale * (matrix?.a || 1));
    const dy = (e.clientY - origin.startY) / (zoomScale * (matrix?.d || 1));
    const next = { x: origin.basePanX + dx, y: origin.basePanY + dy };
    // 60fps pan without a single React re-render or edge recomputation.
    livePanRef.current = next;
    writeTransform(next, zoomScale);
  };

  const stopDragging = (): void => {
    if (!dragOriginRef.current) return;
    dragOriginRef.current = null;
    const finalPan = livePanRef.current;
    livePanRef.current = null;
    if (finalPan) setPan(finalPan); // exactly one React sync per gesture
    setDragging(false);
  };

  const focusedNodeLabel = useMemo(() => {
    if (!focusId) return null;
    return layout.byId.get(focusId)?.node.label ?? focusId;
  }, [focusId, layout.byId]);

  const hover = hovered ? layout.byId.get(hovered)?.node : null;
  // Greedy placement in view coordinates. Never obscure other glyphs with labels.
  const labels = useMemo(() => {
    const occupied = layout.positioned.map(({x, y, r}) => ({x, y, w:r + 2, h:r + 2}));
    const rank = (n: PositionedNode) =>
      n.node.id === hovered ? 4 : n.node.id === effectiveSelectedId ? 3 : n.node.id === focusId ? 2 :
      matchingTagIds?.has(n.node.id) || neighborIds.has(n.node.id) ? 1 : 0;
    const places = new Map<string, {x:number; y:number; text:string}>();
    const sorted = [...layout.positioned].sort((a, b) => rank(b) - rank(a) || b.node.degree - a.node.degree);
    for (const item of sorted) {
      if (places.size >= 9 && rank(item) < 1) break;
      const {x,y,r,node} = item;
      const text = truncateLabel(node.label, rank(item) > 1 ? 15 : 8);
      const w = text.length * 6.5;
      const left = Math.min(VIEW_W - w - 2, Math.max(w + 2, x));
      for (const dy of [r + 14, -r - 14]) {
        if (y + dy < 10 || y + dy > VIEW_H - 10) continue;
        if (occupied.some((b) => Math.abs(left - b.x) < w + b.w && Math.abs(y + dy - b.y) < 9 + b.h)) continue;
        occupied.push({x:left, y:y+dy, w, h:9});
        places.set(node.id, {x:left, y:y+dy, text});
        break;
      }
    }
    return places;
  }, [layout, hovered, effectiveSelectedId, focusId, matchingTagIds, neighborIds]);

  return (
    <section className="atlas-brain" aria-busy={loading}>
      <div className="atlas-brain-head">
        <div className="atlas-split">
          <strong>{props.title}</strong>
          <span className="atlas-meta">{props.subtitle}</span>
        </div>
        <div className="atlas-row">
          <SfSelect ariaLabel={`${props.title}展示深度`} value={depthToString(depth)}
            options={DEPTH_SELECT_OPTIONS} onChange={(val) => props.onDepthChange(stringToDepth(val))}
            style={{ width: 84 }} />
          <SfSelect ariaLabel={`${props.title}标签筛选`} value={activeTag}
            options={[{value: "", label: "全部标签"}, ...availableTags.map((value) => ({value, label: value}))]}
            disabled={!availableTags.length} onChange={setActiveTag} style={{flex:1, minWidth:80}} />
          <span className="atlas-meta">
            {matchingTagIds && `${matchingTagIds.size} 匹配 · `}{nodes.length} 节点 · {edges.length} 边
          </span>
        </div>
      </div>
      <div className="atlas-sonar">
        {loading && !side ? <Pending label="正在构建图谱…" /> : nodes.length === 0 ? (
          <Blank title="暂无图谱节点">
            {sideKey === "human" ? "录入知识库文档或回填知识库标签。" : "新建记忆与职能，再构建关联边。"}
          </Blank>
        ) : (
          <svg
            viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
            width="100%"
            height="100%"
            role="group"
            aria-label={`${props.title}交互式知识图谱`}
            onPointerDown={handleSvgMouseDown}
            onPointerMove={handleSvgMouseMove}
            onPointerUp={stopDragging}
            onLostPointerCapture={stopDragging}
            style={{
              display: "block",
              cursor: dragging ? "grabbing" : "grab",
              userSelect: "none", touchAction: "none",
            }}
          >
            <defs>
              <marker
                id={markerSolidId}
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="5"
                markerHeight="5"
                orient="auto-start-reverse"
              >
                <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--sf-ink-3)" />
              </marker>
              <marker
                id={markerDashedId}
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="4.5"
                markerHeight="4.5"
                orient="auto-start-reverse"
              >
                <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--sf-border-strong)" />
              </marker>
              <marker
                id={markerActiveId}
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="5.5"
                markerHeight="5.5"
                orient="auto-start-reverse"
              >
                <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--sf-accent)" />
              </marker>
            </defs>

            {/* Transform is written imperatively by `writeTransform` so a pan
                gesture never re-renders React at all. */}
            <g ref={attachGraphGroup}>
              {/* Concentric hop reference rings */}
              <ellipse
                cx={CENTER_X}
                cy={CENTER_Y}
                rx={96 * 1.24}
                ry={96 * 0.92}
                fill="none"
                stroke="var(--sf-border)"
                strokeWidth="0.9"
                strokeDasharray="2 4"
                opacity={0.7}
              />
              <ellipse
                cx={CENTER_X}
                cy={CENTER_Y}
                rx={148 * 1.24}
                ry={148 * 0.92}
                fill="none"
                stroke="var(--sf-border)"
                strokeWidth="0.8"
                strokeDasharray="2 5"
                opacity={0.5}
              />

              {/* Edges */}
              {positionedEdges.map(({ edge: e, fromLabel, toLabel, x1, y1, x2, y2 }) => {
                const isIncident =
                  Boolean(effectiveSelectedId)
                  && (e.from === effectiveSelectedId || e.to === effectiveSelectedId);
                const tagDimmed =
                  matchingTagIds !== null
                  && !matchingTagIds.has(e.from)
                  && !matchingTagIds.has(e.to);
                const selDimmed = Boolean(effectiveSelectedId) && !isIncident;
                const baseOpacity = Math.min(edges.length > 96 ? 0.19 : 0.45, Math.max(0.15, 0.15 + e.weight * 0.35));
                const opacity = isIncident ? 0.95 : tagDimmed || selDimmed ? 0.1 : baseOpacity;

                return (
                  <line
                    key={e.id}
                    x1={x1}
                    y1={y1}
                    x2={x2}
                    y2={y2}
                    stroke={isIncident ? "var(--sf-accent)" : e.dashed ? "var(--sf-ink-3)" : "var(--sf-ink-2)"}
                    strokeWidth={isIncident ? 1.8 : 1}
                    strokeDasharray={e.dashed ? "5 4" : undefined}
                    opacity={opacity}
                    markerEnd={`url(#${isIncident ? markerActiveId : e.dashed ? markerDashedId : markerSolidId})`}
                  >
                    <title>
                      {`${fromLabel} → ${toLabel}（${labelGraphEdgeRel(e.rel)}${e.dashed ? " · 弱关联" : ""}）`}
                    </title>
                  </line>
                );
              })}

              {/* Nodes */}
              {layout.positioned.map((item) => {
                const { node, x, y, r, palette } = item;
                const isSelected = node.id === effectiveSelectedId;
                const isFocused = node.id === focusId;
                const isNeighbor = neighborIds.has(node.id);
                const tagMatch = matchingTagIds === null || matchingTagIds.has(node.id);
                const dimmed = (!tagMatch) || (Boolean(effectiveSelectedId) && !isNeighbor);
                const label = labels.get(node.id);

                return (
                  <g
                    key={node.id}
                    data-graph-node="1"
                    aria-pressed={isSelected}
                    onFocus={() => setHovered(node.id)}
                    onBlur={() => setHovered("")}
                    onMouseEnter={() => setHovered(node.id)}
                    onMouseLeave={() => setHovered("")}
                    role="button"
                    tabIndex={0}
                    aria-label={`${node.label}（${NODE_KIND_ZH[node.kind]}，连接度 ${node.degree}）`}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      setSelectedNodeId((prev) => (prev === node.id ? "" : node.id));
                    }}
                    onKeyDown={(ev) => {
                      if (isImeComposing(ev)) return;
                      if (ev.key === "Enter" || ev.key === " ") {
                        ev.preventDefault();
                        setSelectedNodeId((prev) => (prev === node.id ? "" : node.id));
                      }
                    }}
                    style={{ cursor: "pointer", opacity: dimmed && hovered !== node.id && !isSelected ? 0.19 : 1 }}
                  >
                    <title>
                      {`${node.label}\n类型：${NODE_KIND_ZH[node.kind]}\n标签：${node.colorTag || "无"} · 跳层：${node.hop} · 连接度：${node.degree}`}
                    </title>

                    {(isSelected || isFocused) && (
                      <circle
                        cx={x}
                        cy={y}
                        r={r + 5}
                        fill="none"
                        stroke="var(--sf-accent)"
                        strokeWidth={isSelected ? 2.2 : 1.5}
                        strokeDasharray={isFocused && !isSelected ? "3 2" : undefined}
                      />
                    )}

                    {node.kind === "function" ? (
                      <rect
                        x={x - r}
                        y={y - r}
                        width={r * 2}
                        height={r * 2}
                        rx={4.5}
                        fill={palette.fill}
                        stroke={isSelected || hovered === node.id ? "var(--sf-ink)" : palette.stroke}
                        strokeWidth={isSelected ? 2 : 1.4}
                      />
                    ) : (
                      <circle
                        cx={x}
                        cy={y}
                        r={r}
                        fill={palette.fill}
                        stroke={isSelected || hovered === node.id ? "var(--sf-ink)" : palette.stroke}
                        strokeWidth={isSelected ? 2 : 1.4}
                      />
                    )}

                    {label && (
                      <text
                        x={label.x}
                        y={label.y + 4}
                        textAnchor="middle"
                        fontSize={12} stroke="var(--sf-surface)" strokeWidth={4} paintOrder="stroke"
                        fontWeight={isSelected || isFocused ? 650 : 500}
                        fill="var(--sf-ink)"
                        style={{ pointerEvents: "none" }}
                      >
                        {label.text}
                      </text>
                    )}
                  </g>
                );
              })}
            </g>
          </svg>
        )}

        {hover && <div className="atlas-hover-label">{hover.label} · {NODE_KIND_ZH[hover.kind]}</div>}
      </div>
      <div className="atlas-brain-foot">
        <div className="atlas-split">
          <div className="atlas-row">
            <button type="button" className="atlas-icon" aria-label={`${props.title}缩小`} disabled={zoomPct <= ZOOM_MIN}
              onClick={() => setZoomPct((z) => Math.max(ZOOM_MIN, z - ZOOM_STEP))}>−</button>
            <input type="range" aria-label={`${props.title}缩放比例`} min={ZOOM_MIN} max={ZOOM_MAX} step={5}
              value={zoomPct} onChange={(e) => setZoomPct(Number(e.target.value))} />
            <button type="button" className="atlas-icon" aria-label={`${props.title}放大`} disabled={zoomPct >= ZOOM_MAX}
              onClick={() => setZoomPct((z) => Math.min(ZOOM_MAX, z + ZOOM_STEP))}>+</button>
            <span className="atlas-meta">{zoomPct}%</span>
            <button type="button" className="atlas-wiki" onClick={handleResetView}>重置</button>
          </div>
          {focusId && (
            <button type="button" className="atlas-wiki" title={`当前聚焦：${focusedNodeLabel}`}
              onClick={() => { props.onFocusChange(null); handleResetView(); }}>清除聚焦</button>
          )}
        </div>
        <span className="atlas-meta">
          实线为事实关联，虚线为弱关联{sideKey === "ai" && " · 方形为职能，圆形为记忆"}
        </span>
        {side?.truncated && <span className="atlas-issue">共 {side.totalNodesInDb} 个节点，当前按连接度截取。</span>}
      </div>
      {selectedNode && (
        <div className="atlas-detail">
          <strong>{selectedNode.label}</strong>
          <span className="atlas-meta">
            {NODE_KIND_ZH[selectedNode.kind]} · {selectedNode.colorTag || "无标签"} · {selectedNode.hop} 跳 · 连接度 {selectedNode.degree}
          </span>
          <div className="atlas-row">
            <button type="button" className="sf-btn sf-btn-primary sf-btn-sm"
              disabled={focusId === selectedNode.id}
              onClick={() => { handleResetView(); props.onFocusChange(selectedNode.id); }}>
              {focusId === selectedNode.id ? "已是聚焦中心" : "设为聚焦中心"}
            </button>
            <button type="button" className="sf-btn sf-btn-sm"
              onClick={() => props.onOpenProvenance(selectedNode.kind, selectedNode.id)}>
              查看两跳溯源
            </button>
          </div>
          <details>
            <summary>相邻关系 {incidentEdges.length} 条</summary>
            {incidentEdges.map((edge) => {
              const other = edge.from === selectedNode.id ? edge.to : edge.from;
              return <button key={edge.id} className="atlas-wiki" type="button" onClick={() => setSelectedNodeId(other)}>
                {labelGraphEdgeRel(edge.rel)}{edge.dashed && " · 虚线"} · {layout.byId.get(other)?.node.label ?? other}
              </button>;
            })}
          </details>
        </div>
      )}
    </section>
  );
}