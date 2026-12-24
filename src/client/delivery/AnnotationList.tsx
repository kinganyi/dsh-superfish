/**
 * 共享批注列表：时间码/选框/单元格/整片锚点展示、当前时间命中高亮、点击跳转回调与确认状态徽标。
 */
import type { CSSProperties, ReactElement } from "react";
import { formatAnnotationAnchorLabel, isAnnotationActiveAt } from "../delivery-logic/format.ts";
import type { Annotation } from "./types.ts";

export interface AnnotationListProps {
  readonly annotations: readonly Annotation[];
  readonly currentSec?: number;
  readonly activeAnnotationId?: string | null;
  readonly onSelectAnnotation?: (a: Annotation) => void;
  readonly compact?: boolean;
}

export function AnnotationList(props: AnnotationListProps): ReactElement {
  if (props.annotations.length === 0) {
    return (
      <div className="sf-dl-muted" data-testid="annotation-empty" style={{ padding: "16px 10px", textAlign: "center" }}>
        还没有批注，在画面上选框或点击「在此刻留意见」添加第一条。
      </div>
    );
  }

  return (
    <div className="sf-dl-annotation-list" data-testid="annotation-list" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      {props.annotations.map((a) => {
        const timeActive = props.currentSec !== undefined ? isAnnotationActiveAt(a, props.currentSec) : false;
        const isActive = timeActive || props.activeAnnotationId === a.annotationId;
        const anchorLabel = formatAnnotationAnchorLabel(a);
        const itemStyle: CSSProperties = {
          padding: props.compact ? "8px 9px" : "10px 11px",
          borderRadius: 8,
          border: isActive ? "2px solid var(--dl-accent)" : "1px solid var(--dl-border)",
          background: isActive ? "var(--dl-accent-soft)" : "var(--dl-panel)",
          cursor: props.onSelectAnnotation ? "pointer" : "default",
          display: "flex",
          flexDirection: "column",
          gap: 5,
        };
        return (
          <div
            key={a.annotationId}
            className={isActive ? "sf-annotation-item sf-annotation-active" : "sf-annotation-item"}
            data-testid={`annotation-item-${a.annotationId}`}
            data-annotation-id={a.annotationId}
            data-active={isActive ? "true" : "false"}
            style={itemStyle}
            onClick={() => props.onSelectAnnotation?.(a)}
          >
            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
              {typeof a.startSec === "number" ? (
                <button
                  type="button"
                  className="sf-dl-chip sf-dl-mono"
                  data-testid={`annotation-seek-${a.annotationId}`}
                  style={{ fontWeight: 650, color: "var(--dl-accent)", borderColor: "var(--dl-accent)" }}
                  onClick={(e) => {
                    e.stopPropagation();
                    props.onSelectAnnotation?.(a);
                  }}
                >
                  {anchorLabel}
                </button>
              ) : (
                <span className="sf-dl-badge">{anchorLabel}</span>
              )}
              {a.verifiedByOwner ? (
                <span
                  className="sf-dl-badge"
                  data-tone="ok"
                  data-verified-by-owner="true"
                  data-testid={`annotation-verified-${a.annotationId}`}
                >
                  已确认已改好
                </span>
              ) : a.ownerVerdict === "rejected" ? (
                <span
                  className="sf-dl-badge"
                  data-tone="danger"
                  data-verified-by-owner="false"
                  data-testid={`annotation-verified-${a.annotationId}`}
                >
                  退回修改
                </span>
              ) : (
                <span
                  className="sf-dl-badge"
                  data-verified-by-owner="false"
                  data-testid={`annotation-verified-${a.annotationId}`}
                  style={{ opacity: 0.8 }}
                >
                  未确认
                </span>
              )}
            </div>
            <div style={{ fontSize: 12.5, color: "var(--dl-ink)", lineHeight: 1.5 }}>{a.body}</div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, fontSize: 11, color: "var(--dl-ink-3)" }}>
              <span>来自 {a.author}</span>
              {a.mentions?.map((m) => (
                <span key={m} style={{ color: "var(--dl-accent)" }}>@{m.replace(/^@+/, "")}</span>
              ))}
              {a.verdictNote ? <span>退回说明：{a.verdictNote}</span> : null}
            </div>
          </div>
        );
      })}
    </div>
  );
}
