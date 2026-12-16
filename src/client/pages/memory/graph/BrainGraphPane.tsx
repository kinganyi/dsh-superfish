/** Independent focus, selection and camera for each side of the dual graph. */
import {
  useCallback,
  useEffect, useId,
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
import { SfSelect, type SfSelectOption } from "../../../components/SfSelect.tsx";
import { BRAIN_DEPTH_OPTIONS, labelGraphEdgeRel } from "../../../i18n-labels.ts";
import { isImeComposing } from "../../../utils/keyboard.ts";

import { arrange, captions, VIEW_W, VIEW_H, CENTER_X, CENTER_Y } from "./constellation.ts";
import { NodeInspector } from "./NodeInspector.tsx";
import { TidalField } from "./TidalField.tsx";
const ZOOM_MIN = 50;
const ZOOM_MAX = 300;
const ZOOM_STEP = 15;
/** Single source of truth for the pan/zoom transform string. */
function graphTransform(pan: { readonly x: number; readonly y: number }, scale: number): string {
  return `translate(${CENTER_X}, ${CENTER_Y}) scale(${scale}) translate(${-CENTER_X + pan.x}, ${-CENTER_Y + pan.y})`;
}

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

function depthToString(depth: BrainGraphDepth): string {
  return String(depth);
}

function stringToDepth(raw: string): BrainGraphDepth {
  if (raw === "all") return "all";
  if (raw === "2") return 2;
  if (raw === "3") return 3;
  return 1;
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

export interface BrainGraphPaneProps {
  readonly sideKey: "human" | "ai";
  readonly solo: boolean;
  readonly onSolo: () => void;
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

  const [expanded, setExpanded] = useState(false);
  const dragOriginRef = useRef<{
    moved: boolean;
    readonly startX: number;
    readonly startY: number;
    readonly basePanX: number;
    readonly basePanY: number;
  } | null>(null);
  const [dragging, setDragging] = useState(false);
  /** SVG group whose `transform` is written directly during a drag (zero React work). */
  const gRef = useRef<SVGGElement | null>(null);
  /** Live pan while dragging; `null` when the state value is authoritative. */
  const livePanRef = useRef<{ readonly x: number; readonly y: number } | null>(null);

  const nodes = side?.nodes ?? [];
  const edges = side?.edges ?? [];
  const availableTags = side?.availableTags ?? [];

  const activeTag = availableTags.includes(tag) ? tag : "";
  const layout = useMemo(() => arrange(nodes,edges,focusId),[nodes,edges,focusId]);
  // Focus defines the query. Closing the inspector should keep that query intact.
  const effectiveSelectedId = useMemo(() => {
    if (selectedNodeId && layout.byId.has(selectedNodeId)) return selectedNodeId;
    return "";
  }, [layout.byId, selectedNodeId]);

  const selectedPoint = layout.byId.get(effectiveSelectedId);
  useEffect(() => {
    if (selectedNodeId && !selectedPoint) {
      setSelectedNodeId("");
      setExpanded(false);
    }
  }, [selectedNodeId, selectedPoint]);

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
    if (target?.closest("[data-graph-node], [data-graph-caption]")) return;
    if (!e.isPrimary) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragOriginRef.current = {
      moved: false,
      startX: e.clientX,
      startY: e.clientY,
      basePanX: pan.x,
      basePanY: pan.y,
    };
    livePanRef.current = pan;
    e.currentTarget.focus({preventScroll:true});
  };

  const handleSvgMouseMove = (e: ReactPointerEvent<SVGSVGElement>): void => {
    const origin = dragOriginRef.current;
    if (!origin || !e.isPrimary) return;
    if (!origin.moved) {
      if (Math.hypot(e.clientX - origin.startX, e.clientY - origin.startY) <= 4) return;
      origin.moved = true;
      setDragging(true);
    }
    const matrix = e.currentTarget.getScreenCTM();
    const dx = (e.clientX - origin.startX) / (zoomScale * (matrix?.a || 1));
    const dy = (e.clientY - origin.startY) / (zoomScale * (matrix?.d || 1));
    const next = { x: origin.basePanX + dx, y: origin.basePanY + dy };
    // 60fps pan without a single React re-render or edge recomputation.
    livePanRef.current = next;
    writeTransform(next, zoomScale);
  };

  const stopDragging = (e: ReactPointerEvent<SVGSVGElement>): void => {
    const origin = dragOriginRef.current;
    if (!origin || !e.isPrimary) return;
    // A small tap clears selection. Dragging and pointer cancellation preserve it.
    if (e.type === "pointerup" && !origin.moved &&
        Math.hypot(e.clientX-origin.startX, e.clientY-origin.startY) <= 4) dismiss(false);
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

  const ai = sideKey === "ai";
  const hover = layout.byId.get(hovered)?.node;
  const lit = effectiveSelectedId || hover?.id || "";
  const labels = useMemo(() => effectiveSelectedId ? [] : captions(layout.positioned, lit, matchingTagIds),
    [layout, lit, matchingTagIds, effectiveSelectedId]);
  const uid = useId().replace(/:/g,"");
  const marker = `url(#${uid}-arrow)`;
  const halo = `url(#${uid}-halo)`;
  const focusNode = (index:number) => {
    gRef.current?.querySelectorAll<SVGGElement>("[data-graph-node]")[index]?.focus({preventScroll:true});
  };
  const dismiss = (restore = true) => {
    if (restore && selectedPoint) focusNode(layout.positioned.indexOf(selectedPoint));
    setSelectedNodeId("");
    setExpanded(false);
    setHovered("");
  };
  const select = (id:string) => {
    if (id === effectiveSelectedId) return dismiss();
    const i = layout.positioned.findIndex(p => p.node.id === id);
    if (i < 0) return;
    setCursor(i);
    focusNode(i);
    setHovered("");
    setSelectedNodeId(id);
    setExpanded(false);
  };
  const [cursor,setCursor] = useState(0);
  const [query,setQuery] = useState("");
  const hits = query.trim() ? nodes.filter(n=>n.label.toLowerCase().includes(query.trim().toLowerCase())) : [];
  const center = (id:string) => {
    const point = layout.byId.get(id);
    if (!point) return;
    if (id !== effectiveSelectedId) select(id);
    else { setExpanded(false); focusNode(layout.positioned.indexOf(point)); }
    setPan({x:CENTER_X-point.x, y:CENTER_Y-point.y});
    setQuery("");
  };
  return (
    <section className="atlas-brain" aria-busy={loading} data-side={sideKey} aria-label={props.title}
      onKeyDown={e=>{
        if (e.key !== "Escape" || e.defaultPrevented || isImeComposing(e) || !selectedPoint) return;
        e.preventDefault();
        e.stopPropagation();
        if (expanded) { setExpanded(false); focusNode(layout.positioned.indexOf(selectedPoint)); }
        else dismiss();
      }}>
      <div className="atlas-brain-head">
        <div className="atlas-split">
          <div className="atlas-row">
            <svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
              {ai ? <><path d="M12 1 22 7v10l-10 6-10-6V7Z M2 7l10 6 10-6M12 13v10M7 4l10 6v5" /></> :
                <><circle cx="12" cy="12" r="9" /><ellipse cx="12" cy="12" rx="4" ry="9" transform="rotate(35 12 12)" /><path d="m4 7 16 10" /></>}
            </svg>
            <strong>{props.title}</strong>
            <span className="sf-mono">{ai ? "AI" : "HUMAN"}</span>
          </div>
          <button type="button" className="atlas-zoom-side" aria-pressed={props.solo} onClick={props.onSolo}
            aria-label={props.solo ? "返回并排视图" : `单独查看${props.title}`}>
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
              <path d={props.solo ? "M1 5h4V1m6 0v4h4M1 11h4v4m6 0v-4h4" : "M1 6V1h5m4 0h5v5M1 10v5h5m4 0h5v-5"} />
            </svg>{props.solo ? "并排" : "放大"}
          </button>
        </div>
        <div className="atlas-totals">{props.subtitle}</div>
        <div className="atlas-filters">
          <SfSelect ariaLabel={`${props.title}展示深度`} value={depthToString(depth)}
            options={DEPTH_SELECT_OPTIONS} onChange={(val)=>props.onDepthChange(stringToDepth(val))}
            style={{width:80}} />
          <SfSelect ariaLabel={`${props.title}标签筛选`} value={activeTag}
            options={[{value:"",label:"全部标签"}, ...availableTags.map(value=>({value,label:value}))]}
            disabled={!availableTags.length} onChange={setActiveTag} style={{flex:1,minWidth:82}} />
          <div className="atlas-finder">
            <input value={query} type="search" onChange={e=>setQuery(e.target.value)}
              onKeyDown={e=>{
                if(isImeComposing(e)) return;
                if(e.key==="Escape" && query) { e.stopPropagation(); setQuery(""); }
                if(e.key==="Enter" && hits[0]) center(hits[0].id);
              }}
              aria-label={`在${props.title}中定位节点`} placeholder="定位节点" />
            {query.trim() && <div className="atlas-hits">
              {hits.length ? hits.map(node=>
                <button type="button" key={node.id} onClick={()=>center(node.id)}>{node.label}</button>
              ) : <span>当前范围内没有匹配节点</span>}
            </div>}
          </div>
        </div>
      </div>
      <div className="atlas-sonar" data-dragging={dragging} onClick={e=>e.stopPropagation()}>
        {!nodes.length ? <div role="status" className="atlas-no-nodes">
          {loading ? "正在构建图谱…" : !side ? "未加载图谱，请刷新重试" :
            ai ? "暂无节点，可新建记忆与职能，再构建关联边。" : "暂无节点，可录入知识库文档或回填知识库标签。"}
        </div> : (<>
          {/* v3.1: decorative bathymetry lives in its own inert layer (same viewBox, slice + soft
              CSS edge fades) so it can never be hard-cut by the interactive SVG viewport and never
              intercepts pointer/keyboard interaction with the foreground graph. */}
          <div className="atlas-tidal" aria-hidden="true" data-graph-backdrop="1">
            <svg viewBox={`0 0 ${VIEW_W} ${VIEW_H}`} preserveAspectRatio="xMidYMid slice" focusable="false" aria-hidden="true">
              <TidalField ai={ai} />
            </svg>
          </div>
          <svg viewBox={`0 0 ${VIEW_W} ${VIEW_H}`} width="100%" height="100%"
            role="group" tabIndex={-1} aria-label={`${props.title}交互式知识图谱`}
            onPointerDown={handleSvgMouseDown} onPointerMove={handleSvgMouseMove}
            onPointerUp={stopDragging} onPointerCancel={stopDragging} onLostPointerCapture={stopDragging}
            style={{touchAction:"none",cursor:dragging ? "grabbing" : "grab"}}>
            <defs>
              <radialGradient id={uid+"-halo"}>
                <stop stopColor="currentColor" stopOpacity=".9" />
                <stop offset=".29" stopColor="currentColor" stopOpacity=".45" />
                <stop offset="1" stopColor="currentColor" stopOpacity="0" />
              </radialGradient>
              <marker id={uid+"-arrow"} viewBox="0 0 8 8" markerWidth="5" markerHeight="5"
                refX="7" refY="4" orient="auto">
                <path d="M0 0 8 4 0 8 2 4Z" fill="currentColor" />
              </marker>
            </defs>
            <g ref={attachGraphGroup}>
              <g pointerEvents="none">
                {layout.positioned.slice(0,14).map(p=><circle key={p.node.id} cx={p.x} cy={p.y}
                  r={p.r*11} fill={halo} opacity={lit ? .08 : .21} />)}
              </g>
              <g fill="none" aria-hidden="true">
                {layout.paths.map(({a,b,edge,path},i)=>{
                  const active = lit === edge.from || lit === edge.to;
                  const muted = lit || (matchingTagIds && !matchingTagIds.has(edge.from) && !matchingTagIds.has(edge.to));
                  return <g key={edge.id} opacity={active ? (incidentEdges.length > 25 ? .76 : 1) : muted ? .075 : (ai ? .38 : .2)+edge.weight*.15}>
                    <path d={path} stroke={active ? "#e0fcff" : "currentColor"}
                      strokeDasharray={edge.dashed ? "4 5" : undefined} strokeWidth={active ? 1.35 : 1}
                      markerEnd={active ? marker : undefined}>
                      <title>{a.node.label} → {b.node.label} · {labelGraphEdgeRel(edge.rel)}{edge.dashed && " · 弱关联"}</title>
                    </path>
                    {i%13===0 && !edge.dashed && <path d={path} pathLength="100" className="atlas-pulse"
                      style={{animationDelay:-(i%7)*.5+"s"}} stroke="white" strokeWidth="2.5" strokeLinecap="round" strokeDasharray="3 97" />}
                  </g>;
                })}
              </g>
              {layout.positioned.map(({node,x,y,r,power},i)=>{
                const selected = effectiveSelectedId === node.id;
                const active = selected || hovered === node.id;
                const muted = (matchingTagIds && !matchingTagIds.has(node.id)) || (effectiveSelectedId && !neighborIds.has(node.id));
                const fn = node.kind === "function";
                return <g key={node.id} transform={`translate(${x} ${y})`} data-graph-node="1"
                  role="button" tabIndex={i===Math.min(cursor, nodes.length-1) ? 0 : -1}
                  aria-pressed={selected} aria-label={`${node.label}（${NODE_KIND_ZH[node.kind]}，连接度 ${node.degree}）`}
                  onMouseEnter={()=>setHovered(node.id)} onMouseLeave={()=>setHovered("")}
                  onFocus={()=>{setCursor(i);setHovered(node.id)}} onBlur={()=>setHovered("")}
                  onClick={()=>select(node.id)}
                  onKeyDown={ev=>{
                    if(isImeComposing(ev)) return;
                    if (ev.key==="Enter" || ev.key===" ") { ev.preventDefault(); select(node.id); }
                    if (ev.key.startsWith("Arrow")) {
                      ev.preventDefault();
                      const step = ev.key==="ArrowLeft" || ev.key==="ArrowUp" ? -1 : 1;
                      const index = (i+step+nodes.length)%nodes.length;
                      focusNode(index);
                    }
                  }} opacity={muted && !active ? .2 : 1}>
                  <title>{node.label} · {node.colorTag || NODE_KIND_ZH[node.kind]} · {node.hop} 跳 · 连接度 {node.degree}</title>
                  <circle r={Math.max(9,r+3)} fill="transparent" />
                  <g pointerEvents="none">
                    <circle r={active ? r*5 : r*3.6} fill={halo} opacity={active ? 1 : .45+power*.46} />
                    {power>.76 && <path d="M-22 0h44M0-22v44" stroke="currentColor" strokeWidth=".75" opacity=".65" />}
                    {(active || node.id===focusId) && <circle r={r+6} fill="none" stroke="#fff" strokeWidth="1.5" strokeDasharray="6 3" />}
                    {fn ? <rect x={-r} y={-r} width={2*r} height={2*r} rx="1.6" transform="rotate(45)" strokeWidth="1.75" fill="#443582" stroke="currentColor" /> :
                      <circle r={r} fill="currentColor" stroke="#fff" strokeWidth={power>.5 ? 1 : .4} />}
                    <circle r={r*.53} fill="#fff" opacity={.5+power*.5} />
                  </g>
                </g>;
              })}
              <g className="atlas-node-labels" aria-hidden="true">
                {labels.map(({p,x,y,w,text})=><g key={p.node.id} data-graph-caption="" onClick={()=>select(p.node.id)}>
                  <path pointerEvents="none" d={`M${p.x} ${p.y} L${x} ${y}`} stroke="currentColor" strokeWidth="1" opacity=".75" />
                  <rect x={x-w} y={y-13} width={w*2} height="26" rx="4" fill="#08182d" fillOpacity=".91" stroke="currentColor" strokeOpacity=".54" />
                  <text x={x} y={y+5} fill="white" fontSize="14" fontWeight="550" textAnchor="middle">{text}</text>
                </g>)}
              </g>
            </g>
          </svg>
        </>)}
        {selectedPoint && <NodeInspector key={selectedPoint.node.id}
          point={selectedPoint} scale={zoomScale} pan={pan} kind={NODE_KIND_ZH[selectedPoint.node.kind]}
          label={id=>layout.byId.get(id)?.node.label ?? id} edges={incidentEdges}
          expanded={expanded} focused={focusId === effectiveSelectedId}
          onExpand={()=>setExpanded(value=>!value)} onDismiss={()=>dismiss()} onSelect={center}
          onFocus={()=>{
            handleResetView();
            setExpanded(false);
            props.onFocusChange(focusId === effectiveSelectedId ? null : effectiveSelectedId);
          }}
          onTrace={()=>props.onOpenProvenance(selectedPoint.node.kind, effectiveSelectedId)} />}
        {hover && hover.id !== effectiveSelectedId && !dragging && <div className="atlas-hover-label">{hover.label} · {NODE_KIND_ZH[hover.kind]} · 连接度 {hover.degree}</div>}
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
        <div className="atlas-meta">
          {matchingTagIds && `${matchingTagIds.size} 匹配 · `}{nodes.length} 节点 · {edges.length} 边
          {side?.truncated && <span> · 共 {side.totalNodesInDb} 个节点，按连接度截取</span>}
        </div>
      </div>
    </section>
  );
}
