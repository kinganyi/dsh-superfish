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
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import type {
  BrainGraphDepth,
  BrainGraphEdgeDto,
  BrainGraphNodeDto,
  BrainGraphNodeKind,
  BrainGraphSideDto,
} from "../../../api.ts";
import { Badge } from "../../../components/Primitives.tsx";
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
  readonly chipBg: string;
  readonly chipText: string;
}> = [
  { fill: "#3b82f6", stroke: "#1d4ed8", chipBg: "#eff6ff", chipText: "#1d4ed8" },
  { fill: "#10b981", stroke: "#047857", chipBg: "#ecfdf5", chipText: "#047857" },
  { fill: "#f59e0b", stroke: "#b45309", chipBg: "#fffbeb", chipText: "#b45309" },
  { fill: "#8b5cf6", stroke: "#6d28d9", chipBg: "#f5f3ff", chipText: "#6d28d9" },
  { fill: "#ec4899", stroke: "#be185d", chipBg: "#fdf2f8", chipText: "#be185d" },
  { fill: "#06b6d4", stroke: "#0e7490", chipBg: "#ecfeff", chipText: "#0e7490" },
  { fill: "#f97316", stroke: "#c2410c", chipBg: "#fff7ed", chipText: "#c2410c" },
  { fill: "#6366f1", stroke: "#4338ca", chipBg: "#eef2ff", chipText: "#4338ca" },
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
  const [activeTag, setActiveTag] = useState<string>("");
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

  const handleSvgMouseDown = (e: ReactMouseEvent<SVGSVGElement>): void => {
    if (e.button !== 0) return;
    // Ignore drag when clicking directly on an interactive node button group
    const target = e.target as Element | null;
    if (target?.closest("[data-graph-node='1']")) return;
    dragOriginRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      basePanX: pan.x,
      basePanY: pan.y,
    };
    livePanRef.current = pan;
    setDragging(true);
  };

  const handleSvgMouseMove = (e: ReactMouseEvent<SVGSVGElement>): void => {
    const origin = dragOriginRef.current;
    if (!origin) return;
    const dx = (e.clientX - origin.startX) / zoomScale;
    const dy = (e.clientY - origin.startY) / zoomScale;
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

  return (
    <section
      className="sf-card"
      style={{
        padding: "13px 14px",
        display: "flex",
        flexDirection: "column",
        gap: 10,
        minWidth: 0,
      }}
    >
      {/* Header + Stats */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8, flexWrap: "wrap" }}>
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <strong style={{ fontSize: 14.5 }}>{props.title}</strong>
            <Badge tone={sideKey === "human" ? "ok" : "accent"}>
              {nodes.length} 节点 · {edges.length} 边
            </Badge>
            {side?.truncated && (
              <Badge tone="warn">库内共 {side.totalNodesInDb} 节点（已按度数截断）</Badge>
            )}
          </div>
          <div style={{ fontSize: 12, color: "var(--sf-ink-3)", marginTop: 2 }}>{props.subtitle}</div>
        </div>
        {focusId && (
          <button
            type="button"
            className="sf-btn"
            style={{ padding: "3px 8px", fontSize: 11.5 }}
            onClick={() => props.onFocusChange(null)}
            title={`当前聚焦：${focusedNodeLabel ?? focusId}`}
          >
            清除聚焦
          </button>
        )}
      </div>

      {/* Independent Controls: Depth (info breadth) vs Zoom (visual scale) */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: 8,
          flexWrap: "wrap",
          padding: "7px 9px",
          borderRadius: 8,
          background: "var(--sf-surface-subtle)",
          border: "1px solid var(--sf-border)",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <span style={{ fontSize: 12, color: "var(--sf-ink-2)", whiteSpace: "nowrap" }}>展示深度</span>
          <SfSelect
            ariaLabel={`${props.title}展示深度`}
            value={depthToString(depth)}
            options={DEPTH_SELECT_OPTIONS}
            onChange={(val) => props.onDepthChange(stringToDepth(val))}
            style={{ minWidth: 96 }}
          />
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
          <span style={{ fontSize: 12, color: "var(--sf-ink-2)", whiteSpace: "nowrap" }}>缩放</span>
          <button
            type="button"
            className="sf-btn"
            style={{ padding: "2px 7px", fontSize: 12 }}
            aria-label={`${props.title}缩小`}
            disabled={zoomPct <= ZOOM_MIN}
            onClick={() => setZoomPct((z) => Math.max(ZOOM_MIN, z - ZOOM_STEP))}
          >
            -
          </button>
          <input
            type="range"
            aria-label={`${props.title}缩放比例`}
            min={ZOOM_MIN}
            max={ZOOM_MAX}
            step={5}
            value={zoomPct}
            onChange={(e) => setZoomPct(Number(e.target.value))}
            style={{ width: 78, accentColor: "var(--sf-accent)", cursor: "pointer" }}
          />
          <button
            type="button"
            className="sf-btn"
            style={{ padding: "2px 7px", fontSize: 12 }}
            aria-label={`${props.title}放大`}
            disabled={zoomPct >= ZOOM_MAX}
            onClick={() => setZoomPct((z) => Math.min(ZOOM_MAX, z + ZOOM_STEP))}
          >
            +
          </button>
          <span className="sf-num" style={{ fontSize: 11.5, color: "var(--sf-ink-3)", minWidth: 36, textAlign: "right" }}>
            {zoomPct}%
          </span>
          <button
            type="button"
            className="sf-btn"
            style={{ padding: "2px 7px", fontSize: 11.5 }}
            onClick={handleResetView}
          >
            重置
          </button>
        </div>
      </div>

      {/* Tag Filter Chip Strip */}
      {availableTags.length > 0 && (
        <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
          <button
            type="button"
            className={`sf-btn ${activeTag === "" ? "sf-btn-primary" : ""}`}
            style={{ padding: "2px 8px", fontSize: 11 }}
            onClick={() => setActiveTag("")}
          >
            全部标签
          </button>
          {availableTags.slice(0, 14).map((tag) => {
            const selected = activeTag === tag;
            const c = colorForTag(tag);
            return (
              <button
                key={tag}
                type="button"
                className="sf-btn"
                onClick={() => setActiveTag((prev) => (prev === tag ? "" : tag))}
                style={{
                  padding: "2px 8px",
                  fontSize: 11,
                  borderColor: selected ? c.stroke : "var(--sf-border)",
                  background: selected ? c.fill : "var(--sf-surface)",
                  color: selected ? "#ffffff" : "var(--sf-ink-2)",
                  gap: 5,
                }}
              >
                <span
                  aria-hidden="true"
                  style={{
                    width: 7,
                    height: 7,
                    borderRadius: "50%",
                    background: selected ? "#ffffff" : c.fill,
                    display: "inline-block",
                    flexShrink: 0,
                  }}
                />
                {tag}
              </button>
            );
          })}
        </div>
      )}

      {/* Interactive Deterministic SVG Canvas */}
      <div
        style={{
          position: "relative",
          borderRadius: 10,
          border: "1px solid var(--sf-border)",
          background: "var(--sf-surface-subtle)",
          overflow: "hidden",
          minHeight: 340,
        }}
      >
        {loading && nodes.length === 0 ? (
          <div
            style={{
              height: 360,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              color: "var(--sf-ink-3)",
              fontSize: 13,
            }}
          >
            正在构图加载中…
          </div>
        ) : nodes.length === 0 ? (
          <div
            style={{
              height: 360,
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              gap: 6,
              padding: 20,
              textAlign: "center",
              color: "var(--sf-ink-3)",
              fontSize: 12.5,
            }}
          >
            <strong>暂无可展示的图谱节点</strong>
            <span>
              {sideKey === "human"
                ? "请先录入个人知识库文档，或点击上方「回填知识库标签」生成主题聚类。"
                : "请先沉淀记忆与职能，或点击上方「构建记忆关联边」生成语义与血缘脉络。"}
            </span>
          </div>
        ) : (
          <svg
            viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
            width="100%"
            height="360"
            role="img"
            aria-label={`${props.title}交互式知识图谱`}
            onMouseDown={handleSvgMouseDown}
            onMouseMove={handleSvgMouseMove}
            onMouseUp={stopDragging}
            onMouseLeave={stopDragging}
            style={{
              display: "block",
              cursor: dragging ? "grabbing" : "grab",
              userSelect: "none",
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
                const baseOpacity = Math.min(0.82, Math.max(0.25, 0.25 + e.weight * 0.45));
                const opacity = isIncident ? 0.95 : tagDimmed || selDimmed ? 0.1 : baseOpacity;

                return (
                  <line
                    key={e.id}
                    x1={x1}
                    y1={y1}
                    x2={x2}
                    y2={y2}
                    stroke={isIncident ? "var(--sf-accent)" : e.dashed ? "var(--sf-ink-3)" : "var(--sf-ink-2)"}
                    strokeWidth={isIncident ? 2 : e.dashed ? 1.15 : 1.4}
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
                const showLabel =
                  isSelected
                  || isFocused
                  || node.hop === 0
                  || nodes.length <= 28
                  || (Boolean(effectiveSelectedId) && isNeighbor)
                  || (matchingTagIds !== null && tagMatch);

                return (
                  <g
                    key={node.id}
                    data-graph-node="1"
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
                    style={{ cursor: "pointer", opacity: dimmed ? 0.2 : 1 }}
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
                        stroke={isSelected ? "var(--sf-ink)" : palette.stroke}
                        strokeWidth={isSelected ? 2 : 1.4}
                      />
                    ) : (
                      <circle
                        cx={x}
                        cy={y}
                        r={r}
                        fill={palette.fill}
                        stroke={isSelected ? "var(--sf-ink)" : palette.stroke}
                        strokeWidth={isSelected ? 2 : 1.4}
                      />
                    )}

                    {showLabel && (
                      <text
                        x={x}
                        y={y + r + 12}
                        textAnchor="middle"
                        fontSize={isSelected || isFocused ? 11 : 10}
                        fontWeight={isSelected || isFocused ? 650 : 500}
                        fill="var(--sf-ink)"
                        style={{ pointerEvents: "none" }}
                      >
                        {truncateLabel(node.label, isSelected ? 18 : 11)}
                      </text>
                    )}
                  </g>
                );
              })}
            </g>
          </svg>
        )}

        {/* Compact Legend Overlay */}
        <div
          style={{
            position: "absolute",
            left: 8,
            bottom: 8,
            display: "flex",
            alignItems: "center",
            gap: 10,
            padding: "3px 8px",
            borderRadius: 2,
            background: "var(--sf-surface)",
            border: "1px solid var(--sf-border)",
            fontSize: 10.5,
            color: "var(--sf-ink-3)",
            pointerEvents: "none",
          }}
        >
          <span>实线：事实关联</span>
          <span>虚线：弱结构边</span>
          {sideKey === "ai" && <span>方标：职能 · 圆标：记忆</span>}
        </div>
      </div>

      {/* Selected Node Detail Bar */}
      <div
        style={{
          padding: "9px 11px",
          borderRadius: 3,
          background: selectedNode ? "var(--sf-accent-soft)" : "var(--sf-surface-subtle)",
          border: `1px solid ${selectedNode ? "var(--sf-accent-border)" : "var(--sf-border)"}`,
          display: "flex",
          flexDirection: "column",
          gap: 6,
          minHeight: 68,
        }}
      >
        {selectedNode ? (
          <>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", minWidth: 0, flex: 1 }}>
                <strong style={{ fontSize: 13, wordBreak: "break-word" }}>{selectedNode.label}</strong>
                <Badge tone="accent">{NODE_KIND_ZH[selectedNode.kind]}</Badge>
                {selectedNode.colorTag && <Badge tone="neutral">{selectedNode.colorTag}</Badge>}
                <Badge tone="neutral">跳层 {selectedNode.hop}</Badge>
                <Badge tone="neutral">度数 {selectedNode.degree}</Badge>
              </div>
              <div style={{ display: "flex", gap: 6, flexShrink: 0, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="sf-btn sf-btn-primary"
                  style={{ padding: "3px 9px", fontSize: 11.5 }}
                  disabled={focusId === selectedNode.id}
                  onClick={() => props.onFocusChange(selectedNode.id)}
                >
                  {focusId === selectedNode.id ? "已是聚焦中心" : "设为聚焦中心"}
                </button>
                <button
                  type="button"
                  className="sf-btn"
                  style={{ padding: "3px 9px", fontSize: 11.5 }}
                  onClick={() => props.onOpenProvenance(selectedNode.kind, selectedNode.id)}
                >
                  查看两跳溯源
                </button>
              </div>
            </div>
            <div style={{ fontSize: 11.5, color: "var(--sf-ink-2)", display: "flex", gap: 8, flexWrap: "wrap" }}>
              <span>相邻边 {incidentEdges.length} 条</span>
              {incidentEdges.slice(0, 4).map((e) => {
                const otherId = e.from === selectedNode.id ? e.to : e.from;
                const otherLabel = layout.byId.get(otherId)?.node.label ?? otherId;
                return (
                  <span key={e.id} style={{ color: "var(--sf-ink-3)" }}>
                    [{labelGraphEdgeRel(e.rel)}{e.dashed ? "·虚线" : ""}] {truncateLabel(otherLabel, 14)}
                  </span>
                );
              })}
            </div>
          </>
        ) : (
          <div style={{ fontSize: 12, color: "var(--sf-ink-3)", margin: "auto 0" }}>
            点击画布中的任意节点，可高亮其相邻脉络、切换为聚焦中心或打开两跳溯源弹窗；拖拽空白处可平移视角。
          </div>
        )}
      </div>
    </section>
  );
}
