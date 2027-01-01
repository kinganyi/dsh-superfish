/**
 * Lens ④「关系图谱」— 2.X deep-sea dual star map (cyan knowledge / violet AI memory & functions).
 *
 * Self-contained visual layer: styles come exclusively from `./graphStyles.ts`
 * (`RELATION_GRAPH_STYLES` + `RELATION_GRAPH_VARS`) and default to deep-sea `abyss` regardless
 * of host light/dark mode. No ambient warm currents, no fixed side rail, no API-cap diagnostics.
 *
 * Rendering still reuses the production constellation engine (`GraphCanvas`) and live
 * `GET /n1/knowledge/graph` v3 data. Node jumps stay wired to `onOpenMemory` / `onOpenDoc` /
 * `onOpenProposal` and `onStatus`.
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
import { SfCloseIcon, SfPlusIcon, SfSearchIcon } from "../ui/icons.ts";
import { errorMessageOf, getKnowledgeGraph } from "./liveMemoryApi.ts";
import {
  GRAPH_KIND_LABEL,
  graphNeighbors,
  mapKnowledgeGraph,
  toKnowledgeGraphEdgeV3,
  toKnowledgeGraphNodeV3,
  type GraphView,
} from "./memoryLiveMappers.ts";
import type { GraphNodeSpec, GraphRelationFilter, GraphSide } from "./types.ts";
import type { GraphTheme } from "../../stage-n1/knowledge/GraphExtras.tsx";
import { GraphCanvas } from "../../stage-n1/knowledge/Graph.tsx";
import { RELATION_GRAPH_STYLES, RELATION_GRAPH_VARS } from "./graphStyles.ts";
import {
  GRAPH_BUDGET_STEP,
  GRAPH_CORE_BUDGET,
  GRAPH_MAX_PER_SIDE,
  GRAPH_SIDES,
  GRAPH_SIDE_NAME,
  matchesGraphFilter,
  searchGraphNodes,
  selectPaneEdges,
  selectPaneNodes,
  sideOfNode,
  verifiedGraphEdges,
  type GraphPaneLayoutMode,
} from "./graphViewModel.ts";

export interface RelationGraphLensProps {
  readonly onOpenMemory: (memoryId: string) => void | Promise<unknown>;
  readonly onOpenDoc: (docId: string) => void | Promise<unknown>;
  readonly onOpenProposal?: (proposalId: string) => void;
  readonly onStatus: (message: string) => void;
  readonly themeMode?: "light" | "dark";
}

interface FilterOption {
  readonly id: GraphRelationFilter;
  readonly label: string;
  readonly title: string;
  readonly testId: string;
}

const FILTERS: readonly FilterOption[] = Object.freeze([
  { id: "all", label: "全部", title: "全部关系", testId: "graph-filter-all" },
  { id: "memory-doc", label: "文档与记忆", title: "记忆与文档", testId: "graph-filter-memory" },
  { id: "skill", label: "职能", title: "只看职能关联", testId: "graph-filter-skill" },
]);

const NARROW_OPTIONS: readonly { readonly id: GraphPaneLayoutMode; readonly label: string }[] = Object.freeze([
  { id: "knowledge", label: "知识文档" },
  { id: "memory", label: "AI 记忆与职能" },
  { id: "both", label: "双栏" },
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

function MinusGlyph(): ReactElement {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true" focusable="false">
      <line x1="5" y1="12" x2="19" y2="12" />
    </svg>
  );
}

function ResetGlyph(): ReactElement {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.1" />
      <path d="M3.5 4.5v5h5" />
    </svg>
  );
}

function RefreshGlyph({ spinning }: { readonly spinning: boolean }): ReactElement {
  return (
    <svg className={spinning ? "rg-spin" : undefined} width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M20 11a8 8 0 1 0-2.3 5.7" />
      <path d="M20 4v7h-7" />
    </svg>
  );
}

function ThemeGlyph({ theme }: { readonly theme: GraphTheme }): ReactElement {
  return theme === "abyss" ? (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M20 14.2A8.2 8.2 0 0 1 9.8 4 8.2 8.2 0 1 0 20 14.2Z" />
    </svg>
  ) : (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true" focusable="false">
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M19.1 4.9l-1.4 1.4M6.3 17.7l-1.4 1.4" />
    </svg>
  );
}

export function RelationGraphLens(props: RelationGraphLensProps): ReactElement {
  const { onOpenMemory, onOpenDoc, onOpenProposal, onStatus } = props;
  const [palette, setPalette] = useState<GraphTheme>("abyss");
  const [graph, setGraph] = useState<GraphView>(() => emptyGraph());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<GraphRelationFilter>("all");
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [originOpen, setOriginOpen] = useState(false);
  const [jumpError, setJumpError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [narrowMode, setNarrowMode] = useState<GraphPaneLayoutMode>("knowledge");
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
  const degree = selectedNode ? Math.max(selectedNode.degree ?? 0, neighbors.length) : 0;
  const originText = selectedNode
    ? selectedNode.sourceRefs && selectedNode.sourceRefs.length > 0
      ? `来源引用：${selectedNode.sourceRefs.join("、")}`
      : selectedNode.subtitle || selectedNode.preview || "暂无更多来源信息"
    : "";
  const searchHits = useMemo(() => searchGraphNodes(graph.nodes, query, 10), [graph.nodes, query]);
  const showHits = searchOpen && query.trim().length > 0;

  const selectNode = useCallback(
    (id: string): void => {
      const node = nodeById.get(id);
      if (!node) return;
      const side = sideOfNode(node);
      setSelectedNodeId(id);
      setNarrowMode((prev) => (prev === "both" ? "both" : side));
      setOriginOpen(false);
      setJumpError(null);
      onStatus(`已选中${GRAPH_KIND_LABEL[node.kind]}节点`);
    },
    [nodeById, onStatus],
  );

  const handleFilter = (next: GraphRelationFilter): void => {
    setFilter(next);
    setOriginOpen(false);
    setJumpError(null);
    setSideView((prev) => ({
      knowledge: { ...prev.knowledge, budget: GRAPH_CORE_BUDGET, focusId: null },
      memory: { ...prev.memory, budget: GRAPH_CORE_BUDGET, focusId: null },
    }));
    if (selectedNodeId) {
      const full = nodeById.get(selectedNodeId);
      if (!full || !matchesGraphFilter(full, next)) setSelectedNodeId(null);
    }
    const label = FILTERS.find((f) => f.id === next)?.label ?? next;
    onStatus(`筛选已切换：${label}`);
  };

  const updateSide = (side: GraphSide, patch: Partial<SideView>): void => {
    setSideView((prev) => ({ ...prev, [side]: { ...prev[side], ...patch } }));
  };

  const resetView = (side: GraphSide): void => {
    updateSide(side, { zoomPct: 100, pan: { x: 0, y: 0 }, focusId: null });
  };

  const focusNodeOnSide = (side: GraphSide, nodeId: string): void => {
    const isSameFocus = sideView[side].focusId === nodeId;
    if (isSameFocus) {
      updateSide(side, { focusId: null, zoomPct: 100, pan: { x: 0, y: 0 } });
      onStatus("已取消聚焦");
    } else {
      updateSide(side, { zoomPct: 130, pan: { x: 0, y: 0 }, focusId: nodeId });
      onStatus("已聚焦选中节点");
    }
  };

  const showMore = (side: GraphSide): void => {
    setSideView((prev) => ({
      ...prev,
      [side]: { ...prev[side], budget: prev[side].budget + GRAPH_BUDGET_STEP },
    }));
  };

  const openTarget = (action: () => void | Promise<unknown>, failLabel: string): void => {
    setJumpError(null);
    void Promise.resolve()
      .then(action)
      .catch((cause: unknown) => {
        const message = `${failLabel}：${errorMessageOf(cause)}`;
        setJumpError(message);
        onStatus(message);
      });
  };

  const pickSearchHit = (node: GraphNodeSpec): void => {
    if (!matchesGraphFilter(node, filter)) setFilter("all");
    selectNode(node.id);
    const side = sideOfNode(node);
    updateSide(side, { focusId: node.id, zoomPct: 120, pan: { x: 0, y: 0 } });
    setQuery("");
    setSearchOpen(false);
  };

  const closeDetail = useCallback((): void => {
    setSelectedNodeId(null);
    setOriginOpen(false);
    setJumpError(null);
  }, []);

  const styleVars = RELATION_GRAPH_VARS[palette] as CSSProperties;
  const rootClass = `mem-cgraph mem-graph-card rg-root ${palette === "abyss" ? "n1k-abyss" : "n1k-paper"}`;
  const selSide: GraphSide | null = selectedNode ? sideOfNode(selectedNode) : null;

  const renderDetailCard = (side: GraphSide, node: GraphNodeSpec): ReactElement => {
    const sv = sideView[side];
    const summary = node.preview || node.subtitle || node.originSnippet || "暂无更多摘要";
    const tags = (node.tags ?? []).slice(0, 4);
    let openButton: ReactElement | null = null;
    if (node.kind === "pending" && node.proposalId && onOpenProposal) {
      openButton = (
        <button
          type="button"
          className="rg-btn rg-btn-primary"
          data-testid="graph-card-open-proposal"
          title="去确认这条提案"
          onClick={() => openTarget(() => onOpenProposal(node.proposalId!), "打开提案失败")}
        >
          去确认
        </button>
      );
    } else if (node.kind === "memory" && node.memoryId) {
      openButton = (
        <button
          type="button"
          className="rg-btn rg-btn-primary"
          data-testid="graph-card-open-memory"
          title="打开这条记忆"
          onClick={() => openTarget(() => onOpenMemory(node.memoryId!), "打开记忆失败")}
        >
          打开
        </button>
      );
    } else if (node.kind === "doc" && node.docId) {
      openButton = (
        <button
          type="button"
          className="rg-btn rg-btn-primary"
          data-testid="graph-card-open-doc"
          title="打开这篇文档"
          onClick={() => openTarget(() => onOpenDoc(node.docId!), "打开文档失败")}
        >
          打开
        </button>
      );
    }

    return (
      <aside
        className="rg-detail"
        data-testid="graph-node-card"
        data-node-id={node.id}
        data-node-kind={node.kind}
        data-node-side={side}
        aria-label="节点详情"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="rg-detail-top">
          <span className="rg-detail-kind">
            <i className="rg-detail-dot" aria-hidden="true" />
            {GRAPH_KIND_LABEL[node.kind]}
          </span>
          <button
            type="button"
            className="rg-detail-close"
            data-testid="graph-card-close"
            aria-label="关闭节点详情"
            title="关闭"
            onClick={closeDetail}
          >
            <SfCloseIcon size={15} />
          </button>
        </div>
        <h3 className="rg-detail-title" data-testid="graph-card-title">{node.fullLabel}</h3>
        <div className="rg-detail-meta">
          <span data-testid="graph-card-degree">关联 {degree} 条</span>
          <span className="rg-detail-sep" aria-hidden="true">·</span>
          <span data-testid="graph-card-meta">{GRAPH_SIDE_NAME[side]} · 第 {node.layer ?? 1} 层</span>
        </div>
        <p className="rg-detail-summary" data-testid="graph-card-summary">{summary}</p>
        {tags.length > 0 ? (
          <div className="rg-detail-tags">
            {tags.map((tag) => (
              <span key={tag} className="rg-tag">{tag}</span>
            ))}
          </div>
        ) : null}
        {jumpError ? <div className="rg-detail-note" role="status" data-testid="graph-jump-error">{jumpError}</div> : null}

        <div className="rg-detail-actions">
          {openButton}
          <button
            type="button"
            className="rg-btn rg-btn-focus"
            data-testid={`graph-focus-${side}`}
            aria-pressed={sv.focusId === node.id}
            title="聚焦选中"
            onClick={() => focusNodeOnSide(side, node.id)}
          >
            聚焦
          </button>
        </div>

        <div className="rg-detail-subactions">
          <button
            type="button"
            className="rg-link-btn"
            data-testid="graph-card-origin-btn"
            aria-expanded={originOpen}
            onClick={() => setOriginOpen((v) => !v)}
          >
            原地看来路
          </button>
        </div>
        {originOpen ? (
          <div className="rg-detail-origin" data-testid="graph-card-origin">{originText}</div>
        ) : null}

        {neighbors.length > 0 ? (
          <div className="rg-detail-neighbors" data-testid="graph-card-neighbors">
            <div className="rg-neighbors-head">直接相邻 · {neighbors.length}</div>
            <div className="rg-neighbor-list">
              {neighbors.map((n) => {
                const nSide = n.side ?? "memory";
                const shown = (nSide === "knowledge" ? paneKnowledgeIds : paneMemoryIds).has(n.id);
                return (
                  <button
                    key={`${n.id}:${n.rel}`}
                    type="button"
                    className="rg-neighbor"
                    data-testid={`graph-neighbor-${n.id}`}
                    data-neighbor-side={nSide}
                    data-neighbor-shown={shown ? "true" : "false"}
                    title={`${n.label} · ${n.rel}`}
                    onClick={() => selectNode(n.id)}
                  >
                    <span className="rg-neighbor-rel">{n.rel}</span>
                    <span className="rg-neighbor-label">{n.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}
      </aside>
    );
  };

  const renderPane = (side: GraphSide): ReactElement => {
    const paneNodes = side === "knowledge" ? paneKnowledgeNodes : paneMemoryNodes;
    const v3Nodes = side === "knowledge" ? knowledgeV3Nodes : memoryV3Nodes;
    const v3Edges = side === "knowledge" ? knowledgeV3Edges : memoryV3Edges;
    const matched = graph.nodes.filter((n) => sideOfNode(n) === side && matchesGraphFilter(n, filter)).length;
    const sv = sideView[side];
    const activeOnSide = selectedNode && selSide === side ? selectedNode.id : undefined;

    return (
      <section
        key={side}
        className="rg-pane"
        data-side={side}
        data-testid={`graph-pane-${side}`}
        aria-label={`${GRAPH_SIDE_NAME[side]}图谱区`}
      >
        <div className="rg-pane-head">
          <div className="rg-pane-heading">
            <strong className="rg-pane-title" data-testid={`graph-side-title-${side}`}>
              {GRAPH_SIDE_NAME[side]}
            </strong>
            <span className="rg-pane-count" data-testid={`graph-side-count-${side}`}>
              {paneNodes.length} 个节点
            </span>
          </div>
          <div className="rg-zoom" role="group" aria-label={`${GRAPH_SIDE_NAME[side]}缩放`}>
            <button
              type="button"
              className="rg-zoom-btn"
              data-testid={`graph-zoom-out-${side}`}
              aria-label={`${GRAPH_SIDE_NAME[side]}缩小`}
              title="缩小"
              disabled={sv.zoomPct <= ZOOM_MIN}
              onClick={() => updateSide(side, { zoomPct: clampZoom(sv.zoomPct - ZOOM_STEP) })}
            >
              <MinusGlyph />
            </button>
            <span className="rg-zoom-val" data-testid={`graph-zoom-label-${side}`}>
              {sv.zoomPct}%
            </span>
            <button
              type="button"
              className="rg-zoom-btn"
              data-testid={`graph-zoom-in-${side}`}
              aria-label={`${GRAPH_SIDE_NAME[side]}放大`}
              title="放大"
              disabled={sv.zoomPct >= ZOOM_MAX}
              onClick={() => updateSide(side, { zoomPct: clampZoom(sv.zoomPct + ZOOM_STEP) })}
            >
              <SfPlusIcon size={15} style={{ display: "block", flex: "none" }} />
            </button>
            <button
              type="button"
              className="rg-zoom-btn"
              data-testid={`graph-zoom-reset-${side}`}
              aria-label={`复位${GRAPH_SIDE_NAME[side]}`}
              title="复位"
              onClick={() => resetView(side)}
            >
              <ResetGlyph />
            </button>
            {sv.focusId ? (
              <button
                type="button"
                className="rg-zoom-btn"
                data-testid={`graph-clear-focus-${side}`}
                aria-label={`清除${GRAPH_SIDE_NAME[side]}聚焦`}
                title="清除聚焦"
                onClick={() => updateSide(side, { focusId: null, pan: { x: 0, y: 0 } })}
              >
                <SfCloseIcon size={14} />
              </button>
            ) : null}
          </div>
        </div>

        <div className="rg-viewport" data-side={side}>
          {paneNodes.length === 0 ? (
            <div className="rg-pane-empty" data-testid={`graph-pane-empty-${side}`} data-filtered-empty={side}>
              <span>{filter !== "all" ? "当前筛选下暂无节点" : "暂无关系节点"}</span>
              {filter !== "all" ? (
                <button
                  type="button"
                  className="rg-btn-ghost"
                  data-testid={`graph-empty-reset-${side}`}
                  onClick={() => handleFilter("all")}
                >
                  查看全部
                </button>
              ) : null}
            </div>
          ) : (
            <GraphCanvas
              side={side}
              nodes={v3Nodes}
              edges={v3Edges}
              focusId={sv.focusId}
              zoomPct={sv.zoomPct}
              pan={sv.pan}
              activeId={activeOnSide}
              pressedIds={activeOnSide ? new Set([activeOnSide]) : undefined}
              labels
              onSelect={(n) => selectNode(n.id)}
              onZoom={(pct) => updateSide(side, { zoomPct: clampZoom(pct) })}
              onPan={(pan) => updateSide(side, { pan })}
              theme={palette}
              onClear={closeDetail}
            />
          )}

          {matched > paneNodes.length ? (
            <button
              type="button"
              className="rg-load-more"
              data-testid={`graph-show-more-${side}`}
              title={`还有 ${matched - paneNodes.length} 个节点可显示`}
              onClick={() => showMore(side)}
            >
              加载更多
            </button>
          ) : null}

          {selectedNode && selSide === side ? renderDetailCard(side, selectedNode) : null}
        </div>
      </section>
    );
  };

  return (
    <div
      className={rootClass}
      data-testid="graph-lens"
      data-cgraph-theme={palette}
      data-theme={palette}
      data-graph-engine="constellation"
      data-mobile={narrowMode}
      data-narrow={narrowMode}
      aria-busy={loading || undefined}
      style={styleVars}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || e.nativeEvent.isComposing) return;
        if (e.target instanceof HTMLInputElement) return;
        if (selectedNodeId) {
          e.stopPropagation();
          closeDetail();
        }
      }}
    >
      <style>{RELATION_GRAPH_STYLES}</style>

      <div className="rg-toolbar">
        <div className="rg-filters" role="group" aria-label="关系筛选">
          {FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              className="rg-filter-btn"
              aria-pressed={filter === f.id}
              data-active={filter === f.id ? "true" : "false"}
              data-testid={f.testId}
              title={f.title}
              onClick={() => handleFilter(f.id)}
            >
              {f.label}
            </button>
          ))}
        </div>

        <div className="rg-search">
          <span className="rg-search-icon" aria-hidden="true">
            <SfSearchIcon size={15} />
          </span>
          <input
            type="search"
            className="rg-search-input"
            value={query}
            placeholder="搜索定位节点"
            aria-label="搜索定位节点"
            data-testid="graph-search-input"
            onChange={(e) => {
              setQuery(e.target.value);
              setSearchOpen(true);
            }}
            onFocus={() => setSearchOpen(true)}
            onBlur={() => setSearchOpen(false)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Escape") {
                e.stopPropagation();
                setQuery("");
                setSearchOpen(false);
              } else if (e.key === "Enter" && searchHits[0]) {
                e.preventDefault();
                pickSearchHit(searchHits[0]);
              }
            }}
          />
          {showHits ? (
            <div
              className="rg-hits"
              role="group"
              aria-label="匹配节点"
              onMouseDown={(e) => e.preventDefault()}
            >
              {searchHits.length > 0 ? (
                searchHits.map((node) => (
                  <button
                    key={node.id}
                    type="button"
                    className="rg-hit"
                    data-testid={`graph-search-hit-${node.id}`}
                    onClick={() => pickSearchHit(node)}
                  >
                    <span className="rg-hit-dot" data-side={sideOfNode(node)} aria-hidden="true" />
                    <span className="rg-hit-label">{node.fullLabel}</span>
                    <span className="rg-hit-kind">{GRAPH_KIND_LABEL[node.kind]}</span>
                  </button>
                ))
              ) : (
                <div className="rg-hit-empty">未找到匹配节点</div>
              )}
            </div>
          ) : null}
        </div>

        <div className="rg-toolbar-actions">
          <button
            type="button"
            className="rg-tool-btn"
            data-testid="graph-refresh"
            aria-label="刷新图谱"
            title="刷新图谱"
            disabled={loading}
            onClick={() => void loadGraph()}
          >
            <RefreshGlyph spinning={loading} />
            <span>刷新</span>
          </button>
          <button
            type="button"
            className="rg-icon-btn"
            data-testid="graph-theme-toggle"
            aria-label={palette === "abyss" ? "切换浅海亮色" : "切换深海暗色"}
            title={palette === "abyss" ? "切换浅海亮色" : "切换深海暗色"}
            onClick={() => setPalette((prev) => (prev === "abyss" ? "paper" : "abyss"))}
          >
            <ThemeGlyph theme={palette} />
          </button>
        </div>
      </div>

      {loading && graph.nodes.length === 0 ? (
        <div className="rg-state" role="status" data-testid="graph-loading">
          <span className="rg-spinner" aria-hidden="true" />
          <span>正在加载关系图谱…</span>
        </div>
      ) : error && graph.nodes.length === 0 ? (
        <div className="rg-error-wrap">
          <div className="rg-error" role="alert" data-testid="graph-error">
            <span className="rg-error-text">关系图谱加载失败：{error}</span>
            <button type="button" className="rg-btn-ghost" data-testid="graph-retry" onClick={() => void loadGraph()}>
              重试
            </button>
          </div>
        </div>
      ) : graph.nodes.length === 0 ? (
        <div className="rg-empty" data-testid="graph-empty">
          <span>暂无关系节点</span>
        </div>
      ) : (
        <div className="rg-stage">
          {error ? (
            <div className="rg-error" role="alert" data-testid="graph-error">
              <span className="rg-error-text">关系图谱加载失败：{error}</span>
              <button type="button" className="rg-btn-ghost" data-testid="graph-retry" onClick={() => void loadGraph()}>
                重试
              </button>
            </div>
          ) : null}
          <div className="rg-narrow-bar" role="group" aria-label="切换图谱侧">
            {NARROW_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                className="rg-narrow-btn"
                data-testid={`graph-mobile-${opt.id}`}
                aria-pressed={narrowMode === opt.id}
                onClick={() => setNarrowMode(opt.id)}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <div className="rg-brains" data-narrow={narrowMode}>
            {GRAPH_SIDES.map((side) => renderPane(side))}
          </div>
        </div>
      )}

      <div className="rg-legend" data-testid="graph-legend" aria-label="图例">
        <span className="rg-legend-item">
          <span className="rg-legend-glyph" aria-hidden="true">●</span>文档/记忆
        </span>
        <span className="rg-legend-item">
          <span className="rg-legend-glyph rg-legend-violet" aria-hidden="true">◇</span>职能
        </span>
        <span className="rg-legend-item">
          <i className="rg-legend-line" aria-hidden="true" />实线直接关联
        </span>
        <span className="rg-legend-item">
          <i className="rg-legend-line rg-legend-dashed" aria-hidden="true" />虚线间接关联
        </span>
      </div>
    </div>
  );
}
