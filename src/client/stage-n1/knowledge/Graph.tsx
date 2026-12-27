import { useCallback, useEffect, useId, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import type { KnowledgeApiClient } from '../../../shared/stage-n1-contracts.ts';
import type { GraphDepth, KnowledgeGraphEdgeV3, KnowledgeGraphNodeV3, N1KnowledgeGraphPayloadV3 } from '../../../shared/knowledge-graph-v3-contract.ts';
import { pelagic } from './assets/pelagic.ts';
import { indexGraph, type Side } from './layout.ts';
import { arrange, layoutLabels, VIEW_W, VIEW_H, CENTER_X, CENTER_Y } from '../../pages/memory/graph/constellation.ts';
import { toBrainGraphEdge, toBrainGraphNode } from './graph-adapter.ts';
import { GraphNodeDetailModal, type GraphNeighborEntry } from './GraphNodeDetailModal.tsx';
import { Icon, ReadState, useRead } from './ui.tsx';
import {
  GRAPH_THEME_CSS,
  GraphEmptyState,
  GraphToolbar,
  ThemeContours,
  bridgeLineForKnowledgeCanvas,
  collectSourceBridges,
  graphSurfaceStyle,
  graphThemeClass,
  graphThemeStyle,
  type BridgeLine,
  type GraphTheme,
} from './GraphExtras.tsx';

const sides = ['knowledge', 'memory'] as const;
const sideName = { knowledge: '我的知识库', memory: 'AI 记忆与职能' };
const kindName = { doc: '文档', folder: '目录', memory: '记忆', skill: '职能' };
const ZOOM_MIN = 50;
const ZOOM_MAX = 300;
const ZOOM_STEP = 15;

export type GraphSideView = {
  depth: GraphDepth;
  focusId: string | null;
  zoomPct: number;
  pan: { x: number; y: number };
};
export type GraphViewState = Record<Side, GraphSideView>;

export const INITIAL_GRAPH_VIEW: GraphViewState = {
  knowledge: { depth: 'all', focusId: null, zoomPct: 100, pan: { x: 0, y: 0 } },
  memory: { depth: 'all', focusId: null, zoomPct: 100, pan: { x: 0, y: 0 } },
};

export function cleanSummary(raw: string, title = ''): string {
  let text = (raw || '').replace(/\r?\n/g, ' ').trim();
  text = text
    .replace(/^---\s*(?:tags\s*:[^\n]*?\]\s*)?---\s*/i, '')
    .replace(/<\/?[a-zA-Z][^>]*>/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/!\[([^\]]*)$/g, '$1')
    .replace(/!\[/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\\([~*_[\]#()!-])/g, '$1')
    .replace(/(?:^|\s+)#{1,6}\s+/g, ' ')
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/\*\*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (title && text.startsWith(title + ' ')) text = text.slice(title.length + 1).trim();
  return text;
}

function cleanMeta(subtitle: string | undefined, tags: readonly string[], fallback: string): string {
  const parts = [subtitle || '', ...tags].flatMap(s => s.split(' · ')).map(s => s.trim()).filter(Boolean);
  const dedup = Array.from(new Set(parts));
  return dedup.join(' · ') || fallback;
}

type Props = {
  client: KnowledgeApiClient;
  graph: N1KnowledgeGraphPayloadV3;
  selected?: string;
  pending: boolean;
  locked: boolean;
  onLock: (locked: boolean) => void;
  onSelect: (id?: string) => void;
  onRead: (side: Side, id?: string) => void;
  onReviewed: (message: string) => void;
  onClearPending: () => void;
  view?: GraphViewState;
  onViewChange?: (next: GraphViewState) => void;
  readonly onOpenScribe?: () => void;
  readonly onStartEvolveMemory?: () => void;
};

function Provenance({ node, client, close }: { node: KnowledgeGraphNodeV3; client: KnowledgeApiClient; close: () => void }) {
  const request = useCallback(() => client.getItemProvenance(node.readerRef), [client, node.readerRef]);
  const state = useRead(request);
  return <aside className="n1k-origin" aria-label="记忆来历" onKeyDown={e => { if (e.key === 'Escape') close(); }}>
    <div className="n1k-line"><strong className="n1k-cut">{state.data?.title || '记忆来历'}</strong>
      <button type="button" autoFocus aria-label="关闭来历" onClick={close}><Icon name="close" /></button></div>
    {state.data ? <p>{state.data.body || '没有留存来源记录。'}</p> : <ReadState label="来历" {...state} />}
  </aside>;
}

function Caption({ side, node, client, onRead, onReviewed, pending, onClearPending, onLock }: Props & { side: Side; node?: KnowledgeGraphNodeV3 }) {
  const [origin, setOrigin] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const memory = side === 'memory';
  if (!node) return <div className="n1k-leaf n1k-empty">
    <strong>{sideName[side]}</strong>
    <span>{pending && memory ? '没有待核对的记忆了。' : memory ? '没有关联的记忆或职能。' : '没有关联的原文。'}</span>
    {pending && memory ? <button type="button" onClick={onClearPending}>返回全景</button>
      : <button type="button" onClick={() => onRead(side)}>全部查阅 <Icon name="arrow" /></button>}
  </div>;
  const review = async (action: 'approve' | 'reject') => {
    if (saving) return;
    setSaving(true); setFailed(false); onLock(true);
    try {
      await client.reviewMemoryItem({ memoryId: node.id, action });
      onReviewed(action === 'approve' ? '已采纳这条记忆。' : '已拒绝这条记忆。');
    } catch { setFailed(true); setSaving(false); }
    finally { onLock(false); }
  };
  const read = () => onRead(side, node.readerRef);
  return <div data-sf-cap="library.m06.leaf-summary" className="n1k-leaf" data-side={side}>
    <div className="n1k-line">
      <span className="n1k-mark"><Icon name={memory ? node.kind === 'skill' ? 'skill' : 'memory' : 'bookmark'} /></span>
      <button type="button" className="n1k-leafTitle n1k-cut" title={node.title} onClick={read}>{node.title}</button>
      {memory && node.pendingCheck && <span className="n1k-flag">待核对</span>}
      <button type="button" className="n1k-action" disabled={!node.readerRef} aria-expanded={memory ? origin : undefined}
        onClick={memory ? () => setOrigin(!origin) : read}>{memory ? '看来历' : '读原文'} <Icon name="arrow" /></button>
    </div>
    <p className="n1k-preview" title={cleanSummary(node.preview, node.title)}>{cleanSummary(node.preview, node.title) || '暂无摘要'}</p>
    <div className="n1k-line n1k-meta">
      <span className="n1k-cut" title={cleanMeta(node.subtitle, node.tags, kindName[node.kind])}>{cleanMeta(node.subtitle, node.tags, kindName[node.kind])}</span>
      {memory && node.pendingCheck && node.id.startsWith('proposal:') && <>
        {failed && <span className="n1k-danger" role="alert">未提交，请重试</span>}
        <button type="button" disabled={saving} onClick={() => void review('reject')}>拒绝</button>
        <button type="button" className="n1k-primary" disabled={saving} onClick={() => void review('approve')}>{saving ? '提交中…' : '采纳'}</button>
      </>}
    </div>
    {origin && <Provenance node={node} client={client} close={() => setOrigin(false)} />}
  </div>;
}

function graphTransform(pan: { readonly x: number; readonly y: number }, scale: number): string {
  return `translate(${CENTER_X}, ${CENTER_Y}) scale(${scale}) translate(${-CENTER_X + pan.x}, ${-CENTER_Y + pan.y})`;
}

type CanvasProps = {
  side: Side;
  pressedIds?: Set<string>;
  nodes: KnowledgeGraphNodeV3[];
  edges: KnowledgeGraphEdgeV3[];
  focusId: string | null;
  zoomPct: number;
  pan: { x: number; y: number };
  activeId?: string;
  labels: boolean;
  onSelect: (node: KnowledgeGraphNodeV3) => void;
  onZoom: (pct: number) => void;
  onPan: (pan: { x: number; y: number }) => void;
  theme: GraphTheme;
  bridgeLines?: readonly BridgeLine[];
};

function GraphCanvas({ side, nodes, edges, focusId, zoomPct, pan, activeId, pressedIds, labels, onSelect, onZoom, onPan, theme, bridgeLines }: CanvasProps) {
  const [hovered, setHovered] = useState('');
  const [dragging, setDragging] = useState(false);
  const gRef = useRef<SVGGElement | null>(null);
  const dragOriginRef = useRef<{ moved: boolean; startX: number; startY: number; basePanX: number; basePanY: number } | null>(null);
  const livePanRef = useRef<{ x: number; y: number } | null>(null);
  const uid = useId().replace(/:/g, '');
  const zoomScale = zoomPct / 100;

  const brainNodes = useMemo(() => nodes.map(toBrainGraphNode), [nodes]);
  const brainEdges = useMemo(() => edges.map(toBrainGraphEdge), [edges]);
  const nodeById = useMemo(() => new Map(nodes.map((node) => [node.id, node] as const)), [nodes]);
  const layout = useMemo(() => arrange(brainNodes, brainEdges, focusId), [brainNodes, brainEdges, focusId]);

  const writeTransform = useCallback((nextPan: { readonly x: number; readonly y: number }, scale: number): void => {
    gRef.current?.setAttribute('transform', graphTransform(nextPan, scale));
  }, []);

  useEffect(() => {
    writeTransform(livePanRef.current ?? pan, zoomScale);
  }, [layout.positioned.length, pan, zoomScale, writeTransform]);

  const attachGraphGroup = useCallback((el: SVGGElement | null): void => {
    gRef.current = el;
    if (el) el.setAttribute('transform', graphTransform(livePanRef.current ?? pan, zoomScale));
  }, [pan, zoomScale]);

  const handleSvgMouseDown = (e: ReactPointerEvent<SVGSVGElement>): void => {
    if (e.button !== 0) return;
    const target = e.target as Element | null;
    if (target?.closest('[data-graph-node], [data-graph-caption]')) return;
    if (!e.isPrimary) return;
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* jsdom */ }
    dragOriginRef.current = { moved: false, startX: e.clientX, startY: e.clientY, basePanX: pan.x, basePanY: pan.y };
    livePanRef.current = pan;
  };

  const handleSvgMouseMove = (e: ReactPointerEvent<SVGSVGElement>): void => {
    const origin = dragOriginRef.current;
    if (!origin || !e.isPrimary) return;
    if (!origin.moved) {
      if (Math.hypot(e.clientX - origin.startX, e.clientY - origin.startY) <= 4) return;
      origin.moved = true;
      setDragging(true);
    }
    const matrix = e.currentTarget.getScreenCTM?.();
    const dx = (e.clientX - origin.startX) / (zoomScale * (matrix?.a || 1));
    const dy = (e.clientY - origin.startY) / (zoomScale * (matrix?.d || 1));
    const next = { x: origin.basePanX + dx, y: origin.basePanY + dy };
    livePanRef.current = next;
    writeTransform(next, zoomScale);
  };

  const stopDragging = (e: ReactPointerEvent<SVGSVGElement>): void => {
    const origin = dragOriginRef.current;
    if (!origin || !e.isPrimary) return;
    dragOriginRef.current = null;
    const finalPan = livePanRef.current;
    livePanRef.current = null;
    if (finalPan) onPan(finalPan);
    setDragging(false);
  };

  const lit = activeId || hovered || '';
  const neighborIds = useMemo(() => {
    const set = new Set<string>();
    if (!lit) return set;
    set.add(lit);
    for (const edge of edges) if (edge.from === lit || edge.to === lit) { set.add(edge.from); set.add(edge.to); }
    return set;
  }, [edges, lit]);

  const captionList = useMemo(() => labels ? layoutLabels(layout.positioned, lit || null, {
    maxLabels: lit ? 13 : 18,
    minSpacing: lit ? 48 : 92,
    matches: lit ? neighborIds : null,
  }) : [], [labels, layout, lit, neighborIds]);
  const renderPoints = useMemo(() => layout.positioned.slice().sort((a, b) =>
    a.node.degree - b.node.degree
    || a.node.label.localeCompare(b.node.label) || a.node.id.localeCompare(b.node.id),
  ), [layout.positioned]);

  return <svg data-sf-cap="library.m05.force-layout" className="n1k-gsvg" viewBox={`0 0 ${VIEW_W} ${VIEW_H}`} role="group" tabIndex={-1}
    aria-label={`${sideName[side]}关系图谱`}
    onPointerDown={handleSvgMouseDown} onPointerMove={handleSvgMouseMove} onPointerUp={stopDragging} onPointerCancel={stopDragging}
    onLostPointerCapture={stopDragging}
    style={{ touchAction: 'none', cursor: dragging ? 'grabbing' : 'grab' }}>
    <defs>
      <radialGradient id={`${uid}-halo`}>
        <stop stopColor="currentColor" stopOpacity=".9" />
        <stop offset=".29" stopColor="currentColor" stopOpacity=".45" />
        <stop offset="1" stopColor="currentColor" stopOpacity="0" />
      </radialGradient>
      <marker id={`${uid}-arrow`} viewBox="0 0 8 8" markerWidth="5" markerHeight="5" refX="7" refY="4" orient="auto">
        <path d="M0 0 8 4 0 8 2 4Z" fill="currentColor" />
      </marker>
    </defs>
    <g className="n1k-gsvg-bg" aria-hidden="true" pointerEvents="none">
      <rect x={0} y={0} width={VIEW_W} height={VIEW_H} fill="var(--n1k-g-bg)" opacity={1} />
      <ThemeContours theme={theme} />
    </g>
    <g ref={attachGraphGroup}>
      <g pointerEvents="none">
        {layout.positioned.slice(0, 10).map(p => <circle key={p.node.id} cx={p.x} cy={p.y}
          r={p.r * 6} fill={`url(#${uid}-halo)`} opacity={lit ? .05 : .1} />)}
      </g>
      {bridgeLines && bridgeLines.length > 0 && <g className="n1k-bridge-layer" data-bridge-layer="1" pointerEvents="none" aria-hidden="true">
        {bridgeLines.map(line => <line key={line.id} className="n1k-bridge-line" data-bridge-line={line.id} data-bridge-rel={line.rel}
          x1={line.x1} y1={line.y1} x2={line.x2} y2={line.y2}
          stroke="var(--n1k-g-line)" strokeDasharray="4 4" strokeWidth={1} opacity={0.45}>
          <title>跨侧来源桥线 · {line.rel}</title>
        </line>)}
      </g>}
      <g fill="none" aria-hidden="true">
        {layout.paths.map(({ a, b, edge, path }, i) => {
          const active = lit === edge.from || lit === edge.to;
          const muted = Boolean(lit) && !active;
          return <g key={edge.id} opacity={active ? 1 : muted ? .075 : .42 + (edge.weight ?? 0) * .15}>
            <path d={path} stroke={active ? 'var(--n1k-g-active)' : 'currentColor'}
              strokeDasharray={edge.dashed ? '4 5' : undefined} strokeWidth={active ? 1.35 : 1}
              markerEnd={active ? `url(#${uid}-arrow)` : undefined}>
              <title data-sf-cap="library.m08.edge-labels">{a.node.label} → {b.node.label} · {edge.rel}{edge.dashed ? ' · 弱关联' : ''}</title>
            </path>
            {i % 13 === 0 && !edge.dashed && <path d={path} pathLength="100" className="n1k-gpulse"
              style={{ animationDelay: -(i % 7) * .5 + 's' }} stroke="var(--n1k-g-pulse)" strokeWidth="2.5" strokeLinecap="round" strokeDasharray="3 97" />}
          </g>;
        })}
      </g>
      {renderPoints.map(({ node, x, y, r: rawR, power }, i) => {
        const r = Math.max(5, rawR);
        const pnode = nodeById.get(node.id)!;
        const selected = activeId === node.id;
        const active = selected || hovered === node.id;
        const muted = Boolean(activeId) && !neighborIds.has(node.id);
        const fn = pnode.kind === 'skill' || pnode.kind === 'folder';
        return <g key={node.id} className="n1k-gnode" data-side={pnode.side} data-kind={pnode.kind} data-layer={pnode.layer}
          data-pending={pnode.pendingCheck} data-graph-node="1" data-node-id={node.id}
          transform={`translate(${x} ${y})`}
          role="button" tabIndex={i === 0 ? 0 : -1} aria-pressed={pressedIds ? pressedIds.has(node.id) : selected}
          aria-label={`${kindName[pnode.kind]} · ${pnode.title}`}
          onMouseEnter={() => setHovered(node.id)} onMouseLeave={() => setHovered('')}
          onFocus={() => setHovered(node.id)} onBlur={() => setHovered('')}
          onClick={event => { event.stopPropagation(); onSelect(pnode); }}
          onKeyDown={ev => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); ev.stopPropagation(); onSelect(pnode); } }}
          opacity={muted && !active ? .2 : 1}>
          <title>{pnode.title} · {pnode.layer} 层 · {pnode.degree} 条关联</title>
          <circle r={Math.max(10, r + 4)} fill="transparent" />
          <g pointerEvents="none">
            <circle r={active ? r * 4.2 : r * 2.8} fill={`url(#${uid}-halo)`} opacity={active ? .9 : .3 + power * .25} />
            {power > .76 && <path d="M-22 0h44M0-22v44" stroke="currentColor" strokeWidth=".75" opacity=".5" />}
            {(active || node.id === focusId) && <circle r={r + 6} fill="none" stroke="var(--n1k-g-node-ring)" strokeWidth="1.5" strokeDasharray="6 3" />}
            {fn ? <rect x={-r} y={-r} width={2 * r} height={2 * r} rx="1.6" transform="rotate(45)" strokeWidth="1.75" fill="var(--n1k-g-folder)" stroke="currentColor" /> :
              <circle r={r} fill="currentColor" stroke="var(--n1k-g-node-ring)" strokeWidth={1.2} />}
            <circle r={r * .48} fill="var(--n1k-g-node-core)" opacity={.55 + power * .45} />
          </g>
        </g>;
      })}
      <g className="n1k-node-labels" aria-hidden="true">
        {captionList.map(({ p, x, y, w, text }) => {
          const lw = Math.max(w * 1.18, 24);
          return <g key={p.node.id} data-graph-caption="" onClick={() => onSelect(nodeById.get(p.node.id)!)}>
            <path pointerEvents="none" d={`M${p.x} ${p.y} L${x} ${y}`} stroke="currentColor" strokeWidth="1" opacity=".75" />
            <rect x={x - lw} y={y - 15} width={lw * 2} height="30" rx="4" fill="var(--n1k-g-label-bg)" fillOpacity=".91" stroke="currentColor" strokeOpacity=".54" />
            <text x={x} y={y + 5} fill="var(--n1k-g-label-fg)" fontSize="15" fontWeight="550" textAnchor="middle">{text}</text>
          </g>;
        })}
      </g>
    </g>
  </svg>;
}

export function Graph(props: Props) {
  const { graph, selected, onSelect, pending, onRead } = props;
  const view = props.view ?? INITIAL_GRAPH_VIEW;
  const onViewChange = props.onViewChange ?? (() => undefined);
  const [labels, setLabels] = useState(true);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [bridgeOn, setBridgeOn] = useState(false);
  const [theme, setTheme] = useState<GraphTheme>('paper');
  const { peers, links } = useMemo(() => indexGraph(graph), [graph]);

  const kDepth = view.knowledge.depth;
  const mDepth = view.memory.depth;
  const visible = useMemo(() => {
    const allowed = (n: KnowledgeGraphNodeV3) => !pending || (n.side === 'memory' ? n.pendingCheck : peers.get(n.id)?.some(p => p.pendingCheck));
    return graph.nodes.filter(n => {
      const depth = n.side === 'knowledge' ? kDepth : mDepth;
      return allowed(n) && (depth === 'all' || n.layer <= depth);
    });
  }, [graph, pending, peers, kDepth, mDepth]);
  const rawSideCounts = useMemo(() => ({ knowledge: graph.nodes.filter(n => n.side === 'knowledge').length, memory: graph.nodes.filter(n => n.side === 'memory').length }), [graph.nodes]);
  const grouped = useMemo(() => sides.map(side => {
    const allSideNodes = visible.filter(n => n.side === side);
    const shouldTrim = allSideNodes.length > 120 && !view[side].focusId;
    const sideNodes = shouldTrim
      ? allSideNodes.slice().sort((a, b) =>
        b.degree - a.degree || a.layer - b.layer || a.title.localeCompare(b.title) || a.id.localeCompare(b.id),
      ).slice(0, 120)
      : allSideNodes;
    const sideIds = new Set(sideNodes.map(n => n.id));
    const sideEdges = links.filter(e => e.side === side && sideIds.has(e.from) && sideIds.has(e.to));
    return { side, sideNodes, sideEdges, totalVisible: allSideNodes.length, trimmed: shouldTrim };
  }), [visible, links, view.knowledge.focusId, view.memory.focusId]);
  const sourceBridges = useMemo(() => collectSourceBridges(graph.nodes, graph.edges), [graph]);
  const shownNodeIds = useMemo(() => new Set(grouped.flatMap(group => group.sideNodes.map(node => node.id))), [grouped]);
  const visibleBridges = useMemo(
    () => sourceBridges.filter(bridge => shownNodeIds.has(bridge.knowledgeId) && shownNodeIds.has(bridge.memoryId)),
    [sourceBridges, shownNodeIds],
  );
  const bridgeLines = useMemo<BridgeLine[]>(() => {
    if (!bridgeOn || visibleBridges.length === 0) return [];
    const points = new Map<string, { x: number; y: number }>();
    for (const group of grouped) {
      const positioned = arrange(group.sideNodes.map(toBrainGraphNode), group.sideEdges.map(toBrainGraphEdge), view[group.side].focusId).positioned;
      for (const point of positioned) points.set(point.node.id, { x: point.x, y: point.y });
    }
    const lines: BridgeLine[] = [];
    for (const bridge of visibleBridges) {
      const line = bridgeLineForKnowledgeCanvas(bridge, points, view.knowledge, view.memory);
      if (line) lines.push(line);
    }
    return lines;
  }, [bridgeOn, visibleBridges, grouped, view.knowledge, view.memory]);
  const ids = new Set(visible.map(n => n.id));
  const partner = (n: KnowledgeGraphNodeV3) => peers.get(n.id)?.find(other => ids.has(other.id));
  const anchor = visible.find(n => n.id === selected) ?? (pending ? visible.find(n => n.side === 'memory') : visible.find(partner));
  const peer = anchor && partner(anchor) as KnowledgeGraphNodeV3 | undefined;
  const pair = (side: Side): KnowledgeGraphNodeV3 | undefined => anchor ? (anchor.side === side ? anchor : peer) : visible.find(n => n.side === side);
  const activeIds = new Set<string>([anchor?.id, peer?.id].filter((id): id is string => Boolean(id)));

  const changeSide = (side: Side, patch: Partial<GraphSideView>) => {
    onViewChange({ ...view, [side]: { ...view[side], ...patch } });
  };

  const detailNode = detailId ? graph.nodes.find(n => n.id === detailId) ?? null : null;
  const detailNeighbors = useMemo<GraphNeighborEntry[]>(() => {
    if (!detailNode) return [];
    const byId = new Map(graph.nodes.map(n => [n.id, n] as const));
    const out: GraphNeighborEntry[] = [];
    for (const edge of graph.edges) {
      if (edge.from !== detailNode.id && edge.to !== detailNode.id) continue;
      const other = byId.get(edge.from === detailNode.id ? edge.to : edge.from);
      if (other) out.push({ node: other, edge });
    }
    return out;
  }, [detailNode, graph]);

  const choose = (node: KnowledgeGraphNodeV3) => {
    const other: Side = node.side === 'knowledge' ? 'memory' : 'knowledge';
    if (view[other].depth !== 'all' && !partner(node) && peers.has(node.id)) changeSide(other, { depth: 'all' });
    onSelect(node.id);
    setDetailId(node.id);
  };

  const onModalSetFocus = (nodeId: string | null) => {
    if (!detailNode) return;
    changeSide(detailNode.side, { focusId: nodeId });
    setDetailId(null);
  };

  const { knowledgeCount: left, memoryCount: right } = graph;
  const meta = graph.meta;
  const sideStat = (side: Side) => side === 'knowledge'
    ? `${left.docs} 篇文档 · ${left.links} 条关联`
    : `${right.memories} 条记忆 · ${right.skills} 项职能`;

  return <div className={`n1k-spread ${graphThemeClass(theme)}`} data-theme={theme} style={graphThemeStyle(theme)} inert={props.locked} aria-busy={props.locked}>
    <style>{GRAPH_THEME_CSS}</style>
    <section data-sf-cap="library.m01.dual-graph-home" className="n1k-sea" style={graphSurfaceStyle(theme)} aria-label="双图谱">
      <img className="n1k-ambient" src={pelagic} alt="" aria-hidden="true" draggable={false} />
      <div className="n1k-art-frame" style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }}>
        <div className="n1k-g2grid">
          {grouped.map(({ side, sideNodes, sideEdges, totalVisible, trimmed }) => {
            const sideView = view[side];
            const total = side === 'knowledge' ? meta?.totalKnowledgeNodes : meta?.totalMemoryNodes;
            const shown = side === 'knowledge' ? meta?.shownKnowledge : meta?.shownMemory;
            return <section key={side} className="n1k-g2pane" data-side={side} aria-label={`${sideName[side]}图谱区`}>
              <div className="n1k-g2head">
                <button data-sf-cap="library.m02.lens-bar" type="button" className="n1k-name" title={trimmed ? '全景下精选核心节点展示；点 1/2/3 层可按真实层深分层细看' : sideStat(side)} onClick={() => onRead(side)}>
                  <strong>{sideName[side]} <Icon name="arrow" /></strong>
                   <span>{meta?.truncated && typeof total === 'number' && shown !== total ? `当前显示 ${shown} / 共 ${total} 个节点` : sideStat(side)}{trimmed ? ` · 核心 ${sideNodes.length}/${totalVisible}` : ''}</span>
                </button>
                <div className="n1k-g2tools">
                  <div data-sf-cap="library.m03.depth-segments" className="n1k-lens" role="group" aria-label={side === 'knowledge' ? '知识图谱层数' : '记忆图谱层数'}>
                    {(['all', 1, 2, 3] as const).map(d => <button key={String(d)} type="button"
                      aria-pressed={sideView.depth === d}
                      title={d === 'all' ? '显示全部层级' : `显示前 ${d} 层（含第 1 层至第 ${d} 层）`}
                      onClick={() => changeSide(side, { depth: d as GraphDepth })}>{d === 'all' ? '全景' : `${d}层`}</button>)}
                  </div>
                  {sideView.focusId && <button type="button" className="n1k-action" aria-label={`清除${sideName[side]}聚焦`}
                    onClick={() => changeSide(side, { focusId: null })}>清除聚焦</button>}
                </div>
              </div>
              <div className="n1k-gviewport">
                {sideNodes.length === 0
                  ? (rawSideCounts[side] > 0
                    ? <div className="n1k-empty-guide" data-filtered-empty={side} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 12, height: '100%', fontSize: 15 }}>
                        <span style={{ fontSize: 15 }}>当前筛选条件下暂无显示条目（并非空库）</span>
                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
                          {sideView.depth !== 'all' && <button type="button" style={{ fontSize: 15 }} onClick={() => changeSide(side, { depth: 'all' })}>显示全部层级</button>}
                          {pending && props.onClearPending && <button type="button" style={{ fontSize: 15 }} onClick={props.onClearPending}>关闭「待核对」筛选</button>}
                        </div>
                      </div>
                    : <GraphEmptyState side={side} depthAll={sideView.depth === 'all'} onReviewed={props.onReviewed}
                        onOpenScribe={props.onOpenScribe} onStartEvolveMemory={props.onStartEvolveMemory} />)
                  : <GraphCanvas side={side} nodes={sideNodes} edges={sideEdges} focusId={sideView.focusId}
                    zoomPct={sideView.zoomPct} pan={sideView.pan} activeId={anchor?.id} pressedIds={activeIds}
                    labels={labels} onSelect={choose} theme={theme} bridgeLines={side === 'knowledge' ? bridgeLines : undefined}
                    onZoom={pct => changeSide(side, { zoomPct: Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, pct)) })}
                    onPan={pan => changeSide(side, { pan })} />}
              </div>
              <div className="n1k-g2foot">
                <div data-sf-cap="library.m04.zoom-depth" className="n1k-zoom" role="group" aria-label={`${sideName[side]}缩放`}>
                  <button type="button" aria-label={`${sideName[side]}缩小`} disabled={sideView.zoomPct <= ZOOM_MIN}
                    onClick={() => changeSide(side, { zoomPct: Math.max(ZOOM_MIN, sideView.zoomPct - ZOOM_STEP) })}>−</button>
                  <input type="range" aria-label={`${sideName[side]}缩放比例`} min={ZOOM_MIN} max={ZOOM_MAX} step={5}
                    value={sideView.zoomPct} onChange={e => changeSide(side, { zoomPct: Number(e.target.value) })} />
                  <button type="button" aria-label={`${sideName[side]}放大`} disabled={sideView.zoomPct >= ZOOM_MAX}
                    onClick={() => changeSide(side, { zoomPct: Math.min(ZOOM_MAX, sideView.zoomPct + ZOOM_STEP) })}>+</button>
                  <span className="n1k-zoompct">{sideView.zoomPct}%</span>
                  <button type="button" onClick={() => changeSide(side, { zoomPct: 100, pan: { x: 0, y: 0 } })}>重置</button>
                </div>
                <span className="n1k-g2count">{sideNodes.length} 个节点 · {sideEdges.length} 条关联</span>
              </div>
            </section>;
          })}
        </div>
      </div>
      <GraphToolbar bridgeOn={bridgeOn} theme={theme}
        onToggleBridge={() => setBridgeOn(value => !value)}
        onToggleTheme={() => setTheme(value => (value === 'paper' ? 'abyss' : 'paper'))} />
      {bridgeOn && <div className="n1k-bridge-note" role="status">
        {visibleBridges.length > 0 ? `已显示 ${visibleBridges.length} 条跨侧来源桥线` : '当前图谱范围暂无跨侧来源关联数据'}
      </div>}
      <button type="button" className="n1k-labels" aria-pressed={labels} onClick={() => setLabels(!labels)}>
        <Icon name="label" />{labels ? '收起标注' : '显示标注'}
      </button>
    </section>
    <div className="n1k-compare" aria-live="polite">
      {sides.map(side => <Caption {...props} key={`${side}:${pair(side)?.id}`} side={side} node={pair(side)} />)}
    </div>
    <GraphNodeDetailModal open={Boolean(detailNode)} node={detailNode} neighbors={detailNeighbors}
      focused={Boolean(detailNode && view[detailNode.side].focusId === detailNode.id)}
      onClose={() => setDetailId(null)}
      onOpenReader={node => { setDetailId(null); onRead(node.side, node.readerRef); }}
      onSetFocus={onModalSetFocus}
      onOpenNeighbor={id => { if (detailNode) { changeSide(detailNode.side, { focusId: id }); onSelect(id); setDetailId(null); } }} />
  </div>;
}
