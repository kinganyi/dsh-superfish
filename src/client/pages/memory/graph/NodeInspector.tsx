import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { BrainGraphEdgeDto, BrainGraphNodeDto } from "../../../api.ts";
import { FUNCTION_STATUS_ZH, labelGraphEdgeRel } from "../../../i18n-labels.ts";
import { Glyph } from "../../../components/Icons.tsx";
import { AtlasIcon } from "../AtlasUI.tsx";
import { CENTER_X, CENTER_Y, VIEW_W, VIEW_H } from "./constellation.ts";

type Point = { readonly x: number; readonly y: number };

interface InspectorProps {
  readonly point: Point & { readonly r: number; readonly node: BrainGraphNodeDto };
  readonly pan: Point;
  readonly scale: number;
  readonly kind: string;
  readonly focused: boolean;
  readonly expanded: boolean;
  readonly edges: readonly BrainGraphEdgeDto[];
  readonly label: (id: string) => string;
  readonly onSelect: (id: string) => void;
  readonly onExpand: () => void;
  readonly onDismiss: () => void;
  readonly onFocus: () => void;
  readonly onTrace: () => void;
}

const clamp = (n: number, max: number) => Math.min(Math.max(0, n), max);

// Project the node with the same centered, aspect-preserving viewBox as the SVG.
// Dock beside the node when possible. A narrow pane can use the space above or
// below instead. Changes to the card never participate in parent layout.
function placement({ point, pan, scale }: InspectorProps, width: number, height: number) {
  const k = Math.min(width / VIEW_W, height / VIEW_H) * scale;
  const x = clamp(width / 2 + (point.x - CENTER_X + pan.x) * k, width);
  const y = clamp(height / 2 + (point.y - CENTER_Y + pan.y) * k, height);
  const gap = Math.max(22, (point.r + 6) * k + 9);
  const margin = 8;
  const sideSpace = Math.floor(Math.max(x, width - x) - gap - margin);
  const beside = sideSpace >= 214;
  const cardWidth = Math.min(246, beside ? sideSpace : width - 2 * margin);
  const after = x <= width / 2;
  const below = y <= height / 2;
  const left = beside ? (after ? x + gap : x - cardWidth - gap)
    : margin + clamp(x - cardWidth/2 - margin, width - cardWidth - 2 * margin);
  const space = beside ? height - margin * 2 : Math.max(y,height-y) - margin - gap;
  const room = Math.min(height - 2 * margin, Math.max(100,space));
  // Keep the controls pinned to the same side when the list is opened.
  const offset = beside ? clamp((below ? y : height-y)-30, height - 2*margin - 180) + margin
    : Math.min((below ? y : height-y)+gap, height - margin - room);
  const maxHeight = Math.min(300, room, height - offset - margin);
  return {width:cardWidth, left, maxHeight, top:below ? offset : undefined, bottom:below ? undefined : offset};
}

export function NodeInspector(props: InspectorProps): ReactNode {
  const {node} = props.point;
  const card = useRef<HTMLDivElement>(null);
  const [size,setSize] = useState({width:0,height:0});
  useLayoutEffect(() => {
    const stage = card.current?.parentElement;
    if (!stage) return;
    const measure = () => setSize({width:stage.clientWidth,height:stage.clientHeight});
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(stage);
    return () => observer.disconnect();
  }, []);

  const pos = placement(props,size.width,size.height);
  const status = node.meta?.status;
  const text = node.kind === "function" && typeof status === "string"
    ? (FUNCTION_STATUS_ZH[status] ?? status) : node.colorTag || "无标签";
  const meta = `${props.kind} · ${text} · ${node.hop} 跳 · 连接度 ${node.degree}`;
  return (
    <div ref={card} role="region" aria-label={node.label + " 节点详情"} className="atlas-detail"
      data-expanded={props.expanded} data-rise={pos.bottom != null} style={size.width > 0 ? pos : {visibility:"hidden"}}>
      <div className="atlas-detail-title">
        <span className="atlas-detail-mark" data-kind={node.kind} />
        <strong title={node.label}>{node.label}</strong>
        <button type="button" className="atlas-toggle" aria-expanded={props.expanded}
          aria-label={`相邻关系 ${props.edges.length} 条`} title="展开或收起相邻关系"
          onClick={props.onExpand} disabled={!props.edges.length}>
          <AtlasIcon name="link" size={14} />{props.expanded ? "收起" : "相邻"} {props.edges.length}
        </button>
        <button type="button" aria-label="取消选择" title="取消选择 · Esc" onClick={props.onDismiss}>
          <Glyph name="close" size={16} />
        </button>
      </div>
      {(!props.expanded || pos.maxHeight >= 180) && <div className="atlas-node-meta" title={meta}>{meta}</div>}
      {(!props.expanded || pos.maxHeight >= 150) && <div className="atlas-node-actions">
        <button type="button" aria-label={props.focused ? "清除聚焦" : "设为聚焦中心"}
          title={props.focused ? "恢复全图" : "设为聚焦中心"} onClick={props.onFocus}>
          <Glyph name="target" size={14} />{props.focused ? "清除聚焦" : "设为聚焦"}
        </button>
        <button type="button" aria-label="查看两跳溯源" title="查看两跳溯源" onClick={props.onTrace}>
          <AtlasIcon name="graph" size={14} />两跳溯源
        </button>
      </div>}
      {props.expanded && <div className="atlas-relations" role="group" aria-label="相邻关系">
        {props.edges.map(edge => {
          const outgoing = edge.from === node.id;
          const other = outgoing ? edge.to : edge.from;
          const label = props.label(other);
          const rel = labelGraphEdgeRel(edge.rel) + (edge.dashed ? " · 弱关联" : "");
          const full = outgoing ? `${node.label} → ${label}` : `${label} → ${node.label}`;
          return <button type="button" key={edge.id} title={full+" · "+rel} aria-label={full+" · "+rel}
            onClick={()=>props.onSelect(other)}>
            <span>{outgoing ? "→" : "←"}</span><span>{label}</span><small>{rel}</small>
          </button>;
        })}
      </div>}
    </div>
  );
}
