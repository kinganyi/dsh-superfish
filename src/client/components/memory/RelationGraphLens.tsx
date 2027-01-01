/**
 * Lens ④「关系图谱」— the dual star-cluster map (gold knowledge / cyan AI memory).
 *
 * Reuses the existing production constellation implementation instead of a second graph engine:
 *   - `stage-n1/knowledge/Graph.tsx` → exported `GraphCanvas` (two independent panes, each with its
 *     own `arrange()` layout, pan, zoom, focus, labels, glow and pointer/keyboard handling)
 *   - `stage-n1/knowledge/GraphExtras.tsx` → `GRAPH_THEME_CSS`, `ThemeContours`, `graphThemeStyle`
 *   - `stage-n1/knowledge/Currents.tsx` → ambient current canvas
 *   - `pages/memory/graph/constellation.ts` → the layout/label engine used inside `GraphCanvas`
 *
 * Data always comes from the live `GET /n1/knowledge/graph` v3 endpoint. Service `side` and
 * `meta.truncated / total* / shown*` are preserved; totals are never faked from array lengths.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
} from "react";
import { SfButton, SfPlusIcon, SfSearchIcon } from "../ui/index.ts";
import { SfLoading } from "../SfLoading.tsx";
import { UI_RESHAPE_ART_URLS } from "../../agent/home/portrait/assets/manifest.ts";
import { ArtFrame } from "./ArtFrame.tsx";
import { errorMessageOf, getKnowledgeGraph } from "./liveMemoryApi.ts";
import {
  GRAPH_KIND_LABEL,
  graphNeighbors,
  mapKnowledgeGraph,
  toKnowledgeGraphEdgeV3,
  toKnowledgeGraphNodeV3,
  type GraphView,
} from "./memoryLiveMappers.ts";
import type { GraphRelationFilter, GraphSide } from "./types.ts";
import {
  GRAPH_THEME_CSS,
  graphThemeStyle,
  type GraphTheme,
} from "../../stage-n1/knowledge/GraphExtras.tsx";
import { Currents } from "../../stage-n1/knowledge/Currents.tsx";
import { GraphCanvas } from "../../stage-n1/knowledge/Graph.tsx";
import {
  GRAPH_BUDGET_STEP,
  GRAPH_CORE_BUDGET,
  GRAPH_MAX_PER_SIDE,
  GRAPH_SIDES,
  GRAPH_SIDE_NAME,
  filterCounts,
  graphSideTotals,
  matchesGraphFilter,
  selectPaneEdges,
  selectPaneNodes,
  sideOfNode,
  verifiedGraphEdges,
} from "./graphViewModel.ts";

export interface RelationGraphLensProps {
  readonly onOpenMemory: (memoryId: string) => void | Promise<unknown>;
  readonly onOpenDoc: (docId: string) => void | Promise<unknown>;
  readonly onOpenProposal?: (proposalId: string) => void;
  readonly onStatus: (message: string) => void;
  readonly themeMode?: "light" | "dark";
}

const FILTERS: readonly { readonly id: GraphRelationFilter; readonly label: string }[] = Object.freeze([
  { id: "all", label: "全部关系" },
  { id: "memory-doc", label: "记忆与文档" },
  { id: "skill", label: "只看职能关联" },
]);

const ZOOM_MIN = 60;
const ZOOM_MAX = 200;
const ZOOM_STEP = 20;

function emptyGraph(): GraphView {
  return {
    nodes: [],
    edges: [],
    totals: { nodes: 0, edges: 0 },
    meta: {
      present: false,
      truncated: false,
      totalKnowledgeNodes: 0,
      totalMemoryNodes: 0,
      shownKnowledge: 0,
      shownMemory: 0,
    },
    counts: {},
  };
}

interface SideView {
  readonly budget: number;
  readonly zoomPct: number;
  readonly pan: { readonly x: number; readonly y: number };
  readonly focusId: string | null;
}

function defaultSideView(): SideView {
  return { budget: GRAPH_CORE_BUDGET, zoomPct: 100, pan: { x: 0, y: 0 }, focusId: null };
}

function clampZoom(value: number): number {
  return Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, Math.round(value)));
}

/** Existing `Currents` requires ResizeObserver; render it only where the browser provides it. */
function AmbientCurrents({ theme }: { readonly theme: GraphTheme }): ReactElement | null {
  if (typeof ResizeObserver === "undefined") return null;
  return <Currents theme={theme} />;
}

function MinusGlyph(): ReactElement {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      aria-hidden="true"
      focusable="false"
      style={{ display: "block", flex: "none" }}
    >
      <line x1="5" y1="12" x2="19" y2="12" />
    </svg>
  );
}

export function RelationGraphLens(props: RelationGraphLensProps): ReactElement {
  const { onOpenMemory, onOpenDoc, onOpenProposal, onStatus, themeMode } = props;
  const graphTheme: GraphTheme = themeMode === "dark" ? "abyss" : "paper";
  const [graph, setGraph] = useState<GraphView>(() => emptyGraph());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<GraphRelationFilter>("all");
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [originOpen, setOriginOpen] = useState(false);
  const [jumpError, setJumpError] = useState<string | null>(null);
  const [mobileSide, setMobileSide] = useState<GraphSide>("knowledge");
  const [sideView, setSideView] = useState<Record<GraphSide, SideView>>(() => ({
    knowledge: defaultSideView(),
    memory: defaultSideView(),
  }));
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadGraph = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      // Ask for the contract's real per-side maximum (800) so the knowledge cluster is complete
      // and only genuinely oversized memory clusters remain capped — and say so honestly.
      const dto = await getKnowledgeGraph({ maxPerSide: GRAPH_MAX_PER_SIDE });
      if (!mountedRef.current) return;
      setGraph(mapKnowledgeGraph(dto));
    } catch (cause) {
      if (mountedRef.current) setError(errorMessageOf(cause));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadGraph();
  }, [loadGraph]);

  const nodeById = useMemo(() => new Map(graph.nodes.map((n) => [n.id, n] as const)), [graph.nodes]);
  const totals = useMemo(() => graphSideTotals(graph), [graph]);
  const counts = useMemo(() => filterCounts(graph, filter), [graph, filter]);
  const verifiedEdges = useMemo(() => verifiedGraphEdges(graph.nodes, graph.edges), [graph]);

  const paneKnowledgeNodes = useMemo(
    () => selectPaneNodes(graph.nodes, "knowledge", filter, sideView.knowledge.budget, selectedNodeId),
    [graph.nodes, filter, sideView.knowledge.budget, selectedNodeId],
  );
  const paneMemoryNodes = useMemo(
    () => selectPaneNodes(graph.nodes, "memory", filter, sideView.memory.budget, selectedNodeId),
    [graph.nodes, filter, sideView.memory.budget, selectedNodeId],
  );
  const paneKnowledgeIds = useMemo(() => new Set(paneKnowledgeNodes.map((n) => n.id)), [paneKnowledgeNodes]);
  const paneMemoryIds = useMemo(() => new Set(paneMemoryNodes.map((n) => n.id)), [paneMemoryNodes]);
  const paneKnowledgeEdges = useMemo(
    () => selectPaneEdges(graph.nodes, verifiedEdges, "knowledge", paneKnowledgeIds),
    [graph.nodes, verifiedEdges, paneKnowledgeIds],
  );
  const paneMemoryEdges = useMemo(
    () => selectPaneEdges(graph.nodes, verifiedEdges, "memory", paneMemoryIds),
    [graph.nodes, verifiedEdges, paneMemoryIds],
  );

  // The shared pane canvas consumes the v3 contract shape; mapping is pure and keeps `side`.
  const knowledgeV3Nodes = useMemo(() => paneKnowledgeNodes.map(toKnowledgeGraphNodeV3), [paneKnowledgeNodes]);
  const memoryV3Nodes = useMemo(() => paneMemoryNodes.map(toKnowledgeGraphNodeV3), [paneMemoryNodes]);
  const knowledgeV3Edges = useMemo(
    () => paneKnowledgeEdges.map((e) => toKnowledgeGraphEdgeV3(e, "knowledge")),
    [paneKnowledgeEdges],
  );
  const memoryV3Edges = useMemo(
    () => paneMemoryEdges.map((e) => toKnowledgeGraphEdgeV3(e, "memory")),
    [paneMemoryEdges],
  );

  const selectedNode = selectedNodeId ? nodeById.get(selectedNodeId) ?? null : null;
  const neighbors = useMemo(
    () => (selectedNode ? graphNeighbors(graph.nodes, verifiedEdges, selectedNode.id) : []),
    [graph.nodes, verifiedEdges, selectedNode],
  );
  const hiddenNeighborCount = useMemo(
    () =>
      neighbors.filter((n) => {
        const side = n.side ?? "memory";
        return !(side === "knowledge" ? paneKnowledgeIds : paneMemoryIds).has(n.id);
      }).length,
    [neighbors, paneKnowledgeIds, paneMemoryIds],
  );
  const degree = selectedNode ? Math.max(selectedNode.degree ?? 0, neighbors.length) : 0;
  const originText =
    selectedNode && selectedNode.sourceRefs && selectedNode.sourceRefs.length > 0
      ? `来源引用：${selectedNode.sourceRefs.join("、")}`
      : selectedNode?.subtitle || selectedNode?.preview || "暂无更多来源信息";

  const selectNode = (id: string): void => {
    const node = nodeById.get(id);
    if (!node) return;
    const side = sideOfNode(node);
    setSelectedNodeId(id);
    setMobileSide(side);
    setOriginOpen(false);
    setJumpError(null);
    onStatus(`已选中${GRAPH_KIND_LABEL[node.kind]}节点「${node.fullLabel}」`);
  };

  const handleFilter = (next: GraphRelationFilter): void => {
    setFilter(next);
    setOriginOpen(false);
    setJumpError(null);
    // Filtering over the full returned set resets the core budget; a focused/selected node that
    // does not match the new filter is cleared instead of being kept as a ghost selection.
    setSideView((prev) => ({
      knowledge: { ...prev.knowledge, budget: GRAPH_CORE_BUDGET, focusId: null },
      memory: { ...prev.memory, budget: GRAPH_CORE_BUDGET, focusId: null },
    }));
    if (selectedNodeId) {
      const full = nodeById.get(selectedNodeId);
      if (!full || !matchesGraphFilter(full, next)) setSelectedNodeId(null);
    }
    onStatus(`关系筛选已切换为「${FILTERS.find((f) => f.id === next)?.label}」`);
  };

  const updateSide = (side: GraphSide, patch: Partial<SideView>): void => {
    setSideView((prev) => ({ ...prev, [side]: { ...prev[side], ...patch } }));
  };

  const resetView = (side: GraphSide): void => {
    updateSide(side, { zoomPct: 100, pan: { x: 0, y: 0 } });
    onStatus(`${GRAPH_SIDE_NAME[side]}画布已复位到 100%`);
  };

  const focusSelected = (side: GraphSide): void => {
    if (!selectedNode || sideOfNode(selectedNode) !== side) return;
    updateSide(side, { zoomPct: 130, pan: { x: 0, y: 0 }, focusId: selectedNode.id });
    onStatus(`已把「${selectedNode.fullLabel}」设为${GRAPH_SIDE_NAME[side]}的聚焦中心`);
  };

  const clearFocus = (side: GraphSide): void => {
    updateSide(side, { focusId: null });
    onStatus(`已清除${GRAPH_SIDE_NAME[side]}的聚焦`);
  };

  const showMore = (side: GraphSide): void => {
    setSideView((prev) => ({
      ...prev,
      [side]: { ...prev[side], budget: prev[side].budget + GRAPH_BUDGET_STEP },
    }));
  };

  const styleVars = { ...graphThemeStyle(graphTheme) } as CSSProperties;
  const rootClass = `mem-section-card mem-graph-card mem-cgraph n1k-graph ${graphTheme === "abyss" ? "n1k-abyss" : "n1k-paper"}`;
  const renderedNodeTotal = paneKnowledgeNodes.length + paneMemoryNodes.length;
  const renderedEdgeTotal = paneKnowledgeEdges.length + paneMemoryEdges.length;
  const truncatedNote = totals.remainingAll > 0 || graph.meta.truncated;
  const returnedSkills = graph.nodes.filter((n) => n.kind === "skill").length;
  const reportedSkills = graph.counts.memory?.skills;
  const missingSkills =
    typeof reportedSkills === "number" ? Math.max(0, reportedSkills - returnedSkills) : 0;

  const renderPane = (side: GraphSide): ReactElement => {
    const paneNodes = side === "knowledge" ? paneKnowledgeNodes : paneMemoryNodes;
    const paneEdges = side === "knowledge" ? paneKnowledgeEdges : paneMemoryEdges;
    const v3Nodes = side === "knowledge" ? knowledgeV3Nodes : memoryV3Nodes;
    const v3Edges = side === "knowledge" ? knowledgeV3Edges : memoryV3Edges;
    const sv = sideView[side];
    const sideTotal = totals[side].total;
    const matched = counts[side];
    const sideHasAnyReturned = totals[side].returned > 0;
    const filteredEmpty = matched === 0;
    const hiddenNeighbors =
      neighbors.filter((n) => {
        const ns = n.side ?? "memory";
        return ns === side && !(side === "knowledge" ? paneKnowledgeIds : paneMemoryIds).has(n.id);
      }).length;
    const emptyCopy = filteredEmpty
      ? filter !== "all"
        ? "当前筛选条件下暂无显示条目（并非空库）"
        : sideHasAnyReturned
          ? "当前核心视图内暂无该侧节点"
          : side === "knowledge"
            ? "这一侧暂时没有知识库节点"
            : "这一侧暂时没有记忆或职能节点"
      : "";
    return (
      <section
        key={side}
        className="n1k-g2pane mem-g2pane"
        data-side={side}
        data-testid={`graph-pane-${side}`}
        aria-label={`${GRAPH_SIDE_NAME[side]}图谱区`}
      >
        <div className="n1k-g2head mem-g2head">
          <div className="mem-g2-title">
            <strong className="mem-g2-name" data-testid={`graph-side-title-${side}`}>
              {GRAPH_SIDE_NAME[side]}
            </strong>
            <span className="mem-g2-count" data-testid={`graph-side-count-${side}`}>
              显示 {paneNodes.length} / 共 {sideTotal} 个节点
              {filter !== "all" ? ` · 筛选命中 ${matched} 个已返回节点` : ""}
            </span>
          </div>
          <div className="mem-g2-tools" role="group" aria-label={`${GRAPH_SIDE_NAME[side]}缩放与聚焦`}>
            <SfButton
              variant="secondary"
              size="sm"
              data-testid={`graph-zoom-out-${side}`}
              aria-label={`${GRAPH_SIDE_NAME[side]}缩小`}
              icon={<MinusGlyph />}
              disabled={sv.zoomPct <= ZOOM_MIN}
              onClick={() => updateSide(side, { zoomPct: clampZoom(sv.zoomPct - ZOOM_STEP) })}
            />
            <span className="mem-g2-zoom" data-testid={`graph-zoom-label-${side}`}>
              {sv.zoomPct}%
            </span>
            <SfButton
              variant="secondary"
              size="sm"
              data-testid={`graph-zoom-in-${side}`}
              aria-label={`${GRAPH_SIDE_NAME[side]}放大`}
              icon={<SfPlusIcon size={16} style={{ display: "block", flex: "none" }} />}
              disabled={sv.zoomPct >= ZOOM_MAX}
              onClick={() => updateSide(side, { zoomPct: clampZoom(sv.zoomPct + ZOOM_STEP) })}
            />
            <SfButton
              variant="secondary"
              size="sm"
              data-testid={`graph-zoom-reset-${side}`}
              onClick={() => resetView(side)}
            >
              复位
            </SfButton>
            <SfButton
              variant="secondary"
              size="sm"
              data-testid={`graph-focus-${side}`}
              disabled={!selectedNode || sideOfNode(selectedNode) !== side}
              icon={<SfSearchIcon size={16} />}
              onClick={() => focusSelected(side)}
            >
              聚焦选中
            </SfButton>
            {sv.focusId ? (
              <SfButton
                variant="ghost"
                size="sm"
                data-testid={`graph-clear-focus-${side}`}
                onClick={() => clearFocus(side)}
              >
                清除聚焦
              </SfButton>
            ) : null}
          </div>
          {sv.focusId ? (
            <span className="mem-g2-focus-note" data-testid={`graph-focus-note-${side}`}>
              正在聚焦：{nodeById.get(sv.focusId)?.fullLabel ?? sv.focusId}
              {hiddenNeighbors > 0 ? ` · 直接相邻里还有 ${hiddenNeighbors} 个在此侧未显示` : ""}
            </span>
          ) : null}
        </div>

        <div className="n1k-gviewport mem-g2-viewport">
          {paneNodes.length === 0 ? (
            <div className="n1k-empty-guide mem-g2-empty" data-testid={`graph-pane-empty-${side}`} data-filtered-empty={side}>
              <span>{emptyCopy}</span>
              <div className="n1k-empty-actions mem-g2-empty-actions">
                {filter !== "all" ? (
                  <button
                    type="button"
                    data-testid={`graph-empty-reset-${side}`}
                    onClick={() => handleFilter("all")}
                  >
                    查看全部关系
                  </button>
                ) : (
                  <button type="button" data-testid={`graph-empty-retry-${side}`} onClick={() => void loadGraph()}>
                    重新读取
                  </button>
                )}
              </div>
            </div>
          ) : (
            <GraphCanvas
              side={side}
              nodes={v3Nodes}
              edges={v3Edges}
              focusId={sv.focusId}
              zoomPct={sv.zoomPct}
              pan={sv.pan}
              activeId={selectedNode && sideOfNode(selectedNode) === side ? selectedNode.id : undefined}
              pressedIds={new Set(selectedNode && sideOfNode(selectedNode) === side ? [selectedNode.id] : [])}
              labels
              onSelect={(node) => selectNode(node.id)}
              onZoom={(pct) => updateSide(side, { zoomPct: clampZoom(pct) })}
              onPan={(pan) => updateSide(side, { pan })}
              theme={graphTheme}
              onClear={() => setSelectedNodeId(null)}
            />
          )}
        </div>

        <div className="n1k-g2foot mem-g2-foot">
          <span className="n1k-g2count" data-testid={`graph-side-foot-${side}`}>
            {paneNodes.length} 个节点 · {paneEdges.length} 条关联
          </span>
          {matched > paneNodes.length ? (
            <SfButton
              variant="secondary"
              size="sm"
              data-testid={`graph-show-more-${side}`}
              onClick={() => showMore(side)}
            >
              显示更多（还有 {matched - paneNodes.length} 个）
            </SfButton>
          ) : totals[side].remaining > 0 ? (
            <span className="mem-g2-limit" data-testid={`graph-side-limit-${side}`}>
              接口上限外尚有 {totals[side].remaining} 个未返回
            </span>
          ) : (
            <span className="mem-g2-limit">已显示当前筛选下的全部已返回节点</span>
          )}
        </div>
      </section>
    );
  };

  return (
    <div
      className={rootClass}
      data-testid="graph-lens"
      data-cgraph-theme={graphTheme}
      data-theme={graphTheme}
      data-graph-engine="constellation"
      data-mobile={mobileSide}
      style={styleVars}
    >
      <style>{GRAPH_THEME_CSS}</style>
      <div className="mem-cgraph-ambient" data-testid="graph-ambient" aria-hidden="true">
        <AmbientCurrents theme={graphTheme} />
      </div>

      <div className="mem-graph-toolbar mem-cgraph-toolbar">
        <div className="mem-chip-row" role="group" aria-label="按关系类型筛选星图">
          {FILTERS.map((f) => {
            const active = filter === f.id;
            return (
              <button
                key={f.id}
                type="button"
                className="mem-chip"
                aria-pressed={active}
                data-active={active ? "true" : "false"}
                data-testid={`graph-filter-${f.id === "all" ? "all" : f.id === "memory-doc" ? "memory" : "skill"}`}
                onClick={() => handleFilter(f.id)}
              >
                {f.label}
              </button>
            );
          })}
        </div>
        <span className="mem-tag-meta mem-cgraph-hint">金色知识团 · 青色记忆团，两侧独立排布与缩放</span>
      </div>

      {loading ? (
        <div className="mem-origin-card mem-cgraph-state" data-testid="graph-loading">
          <SfLoading scene="memory" variant="block" label="正在整理关系星图…" delayMs={120} testId="graph-loading-view" />
        </div>
      ) : error ? (
        <div className="mem-inline-error" role="alert" data-testid="graph-error">
          <span>关系图谱读取失败：{error}</span>
          <SfButton variant="secondary" size="sm" data-testid="graph-retry" onClick={() => void loadGraph()}>
            重试
          </SfButton>
        </div>
      ) : graph.nodes.length === 0 ? (
        <div className="mem-corpus-empty" data-testid="graph-empty">
          <ArtFrame
            src={UI_RESHAPE_ART_URLS.stillLife}
            alt="画本与植物静物水彩插画"
            className="mem-corpus-empty-frame"
            position="center 62%"
            eager
          />
          <div className="mem-empty-copy">
            <h3>还没有连成星图</h3>
            <p>当记忆、文档、目录与职能之间有了出处或引用关联，这里会亮起第一张关系星图。</p>
          </div>
        </div>
      ) : (
        <>
          <div className="mem-cgraph-count-row">
            <div className="mem-graph-count mem-cgraph-count" data-testid="graph-count">
              显示 {renderedNodeTotal} / 共 {totals.totalAll} 个关系节点 · {renderedEdgeTotal} 条关系
              {filter !== "all" ? (
                <span data-testid="graph-filter-count">（当前筛选在已返回节点中命中 {counts.total} 个）</span>
              ) : null}
            </div>
            {truncatedNote ? (
              <div className="mem-cgraph-cap" data-testid="graph-api-cap">
                接口每侧上限 {GRAPH_MAX_PER_SIDE}：知识已返回 {totals.knowledge.returned} / 共{" "}
                {totals.knowledge.total}，记忆已返回 {totals.memory.returned} / 共 {totals.memory.total}
                {totals.remainingAll > 0 ? `；尚有 ${totals.remainingAll} 个节点未返回，以上计数不把它们算作已显示` : ""}
              </div>
            ) : null}
            {filter === "skill" ? (
              <div className="mem-cgraph-cap" data-testid="graph-skill-cap">
                职能：本次接口返回 {returnedSkills} 项
                {typeof reportedSkills === "number"
                  ? ` / 全图 ${reportedSkills} 项${missingSkills > 0 ? `，尚有 ${missingSkills} 项未随接口返回（可用显示更多或聚焦具体职能查看已返回项）` : ""}`
                  : "（全图职能数未提供）"}
              </div>
            ) : null}
          </div>

          <div className="n1k-mobileSwitch mem-cgraph-mobile" role="group" aria-label="切换图谱侧">
            {GRAPH_SIDES.map((side) => (
              <button
                key={side}
                type="button"
                data-testid={`graph-mobile-${side}`}
                aria-pressed={mobileSide === side}
                onClick={() => setMobileSide(side)}
              >
                {GRAPH_SIDE_NAME[side]}
              </button>
            ))}
          </div>

          <div className="mem-graph-stage mem-cgraph-stage">
            <section className="n1k-sea mem-cgraph-sea" aria-label="双图谱">
              <div className="n1k-g2grid mem-g2grid">{GRAPH_SIDES.map((side) => renderPane(side))}</div>
            </section>

            {selectedNode ? (
              <aside
                className="mem-graph-info mem-cgraph-info"
                data-testid="graph-node-card"
                data-node-id={selectedNode.id}
                data-node-kind={selectedNode.kind}
                data-node-side={sideOfNode(selectedNode)}
                aria-label="选中节点信息"
              >
                <div className="mem-graph-info-head">
                  <span className="mem-category-chip">
                    {GRAPH_KIND_LABEL[selectedNode.kind]}
                    {selectedNode.pendingCheck ? " · 待核对" : ""}
                  </span>
                  <SfButton
                    variant="ghost"
                    size="sm"
                    data-testid="graph-card-close"
                    onClick={() => setSelectedNodeId(null)}
                  >
                    收起
                  </SfButton>
                </div>
                <h3 className="mem-graph-info-title" data-testid="graph-card-title">
                  {selectedNode.fullLabel}
                </h3>
                <div className="mem-graph-degree" data-testid="graph-card-degree">
                  关联 {degree} 条
                </div>
                <div className="mem-graph-degree" data-testid="graph-card-meta">
                  {GRAPH_SIDE_NAME[sideOfNode(selectedNode)]} · 第 {selectedNode.layer ?? 1} 层
                  {selectedNode.pendingCheck ? " · 待核对" : ""}
                </div>

                <div className="mem-origin-card" data-testid="graph-card-summary">
                  {selectedNode.preview || selectedNode.subtitle || "这个节点暂时没有更多摘要。"}
                </div>
                {selectedNode.tags && selectedNode.tags.length > 0 ? (
                  <div className="mem-tag-badges">
                    {selectedNode.tags.map((t) => (
                      <span key={t} className="mem-tag-pill">
                        {t}
                      </span>
                    ))}
                  </div>
                ) : null}
                {jumpError ? (
                  <div className="mem-inline-error" role="alert">
                    {jumpError}
                  </div>
                ) : null}

                <div className="mem-graph-info-actions">
                  <SfButton
                    variant="secondary"
                    size="sm"
                    data-testid="graph-card-origin-btn"
                    aria-expanded={originOpen}
                    onClick={() => setOriginOpen((v) => !v)}
                  >
                    原地看来路
                  </SfButton>
                  {selectedNode.kind === "pending" && selectedNode.proposalId && onOpenProposal ? (
                    <SfButton
                      variant="primary"
                      data-testid="graph-card-open-proposal"
                      onClick={() => {
                        setJumpError(null);
                        try {
                          onOpenProposal(selectedNode.proposalId!);
                        } catch (cause) {
                          setJumpError(`打开提案失败：${errorMessageOf(cause)}`);
                        }
                      }}
                    >
                      去确认这条提案
                    </SfButton>
                  ) : null}
                  {selectedNode.kind === "memory" && selectedNode.memoryId ? (
                    <SfButton
                      variant="primary"
                      data-testid="graph-card-open-memory"
                      onClick={() => {
                        setJumpError(null);
                        void Promise.resolve(onOpenMemory(selectedNode.memoryId!)).catch((cause) => {
                          setJumpError(`打开记忆失败：${errorMessageOf(cause)}`);
                        });
                      }}
                    >
                      打开这条记忆
                    </SfButton>
                  ) : null}
                  {selectedNode.kind === "doc" && selectedNode.docId ? (
                    <SfButton
                      variant="primary"
                      data-testid="graph-card-open-doc"
                      onClick={() => {
                        setJumpError(null);
                        void Promise.resolve(onOpenDoc(selectedNode.docId!)).catch((cause) => {
                          setJumpError(`打开文档失败：${errorMessageOf(cause)}`);
                        });
                      }}
                    >
                      打开这篇文档
                    </SfButton>
                  ) : null}
                </div>

                {originOpen ? (
                  <div className="mem-origin-card" data-testid="graph-card-origin">
                    {originText}
                  </div>
                ) : null}

                {neighbors.length > 0 ? (
                  <div className="mem-neighbor-block" data-testid="graph-card-neighbors">
                    <div className="mem-field-label">
                      直接相邻（{neighbors.length} 条真实关系
                      {hiddenNeighborCount > 0 ? ` · ${hiddenNeighborCount} 个当前未显示` : ""}）
                    </div>
                    <div className="mem-neighbor-chips">
                      {neighbors.map((n) => {
                        const nSide = n.side ?? "memory";
                        const shown = (nSide === "knowledge" ? paneKnowledgeIds : paneMemoryIds).has(n.id);
                        return (
                          <button
                            key={`${n.id}:${n.rel}`}
                            type="button"
                            className="mem-neighbor-chip"
                            data-testid={`graph-neighbor-${n.id}`}
                            data-neighbor-side={nSide}
                            data-neighbor-shown={shown ? "true" : "false"}
                            onClick={() => selectNode(n.id)}
                          >
                            <span className="mem-neighbor-kind">
                              {GRAPH_KIND_LABEL[n.kind]} · {n.rel}
                            </span>
                            {n.label}
                            {!shown ? (
                              <span className="mem-neighbor-hidden" data-testid={`graph-neighbor-hidden-${n.id}`}>
                                未显示
                              </span>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : null}
              </aside>
            ) : null}
          </div>
        </>
      )}

      <div className="mem-graph-legend mem-cgraph-legend" data-testid="graph-legend" aria-label="图例">
        <span className="mem-legend-group" data-legend-group="knowledge">
          <strong style={{ color: "var(--n1k-g-knowledge)" }}>我的知识库</strong>
          <span className="mem-legend-item" data-legend-kind="doc">
            <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="12" r="6.5" fill="var(--n1k-g-knowledge)" stroke="var(--n1k-g-label-bg)" strokeWidth="1.8" />
            </svg>
            文档
          </span>
          <span className="mem-legend-item" data-legend-kind="folder">
            <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
              <rect x="6" y="6" width="12" height="12" rx="1.6" transform="rotate(45 12 12)" fill="var(--n1k-g-folder)" stroke="var(--n1k-g-knowledge)" strokeWidth="1.8" />
            </svg>
            目录
          </span>
        </span>
        <span className="mem-legend-group" data-legend-group="memory">
          <strong style={{ color: "var(--n1k-g-memory)" }}>AI 记忆与职能</strong>
          <span className="mem-legend-item" data-legend-kind="memory">
            <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="12" r="6.5" fill="var(--n1k-g-memory)" stroke="var(--n1k-g-label-bg)" strokeWidth="1.8" />
            </svg>
            记忆
          </span>
          <span className="mem-legend-item" data-legend-kind="skill">
            <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
              <rect x="6" y="6" width="12" height="12" rx="1.6" transform="rotate(45 12 12)" fill="var(--n1k-g-folder)" stroke="var(--n1k-g-memory)" strokeWidth="1.8" />
            </svg>
            职能
          </span>
          <span className="mem-legend-item" data-legend-kind="pending">
            <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="12" r="5.4" fill="var(--n1k-g-memory)" stroke="var(--n1k-g-label-bg)" strokeWidth="1.4" />
              <circle cx="12" cy="12" r="8" fill="none" stroke="var(--n1k-g-memory)" strokeWidth="1.2" strokeDasharray="3 3" />
            </svg>
            待核对提案
          </span>
        </span>
        <span className="mem-legend-item" data-legend-edge="direct">
          <svg width="28" height="12" viewBox="0 0 28 12" aria-hidden="true">
            {/* Same gold as Graph.tsx knowledge edges (currentColor per side), readable on both themes. */}
            <line x1="1" y1="6" x2="27" y2="6" stroke="var(--n1k-g-knowledge)" strokeWidth="1.6" />
          </svg>
          直接关系
        </span>
        <span className="mem-legend-item" data-legend-edge="weak">
          <svg width="28" height="12" viewBox="0 0 28 12" aria-hidden="true">
            {/* Same cyan as Graph.tsx memory edges (currentColor per side); dashed = weak/contains. */}
            <line x1="1" y1="6" x2="27" y2="6" stroke="var(--n1k-g-memory)" strokeWidth="1.6" strokeDasharray="4 3" />
          </svg>
          目录包含 / 弱关联
        </span>
      </div>
    </div>
  );
}
