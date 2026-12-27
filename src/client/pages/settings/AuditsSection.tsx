/**
 * 设置 · 安全审计日志
 * (`src/client/pages/settings/AuditsSection.tsx`).
 */
import type { ReactNode } from "react";
import type { AuditRowDto } from "../../api.ts";
import { Badge } from "../../components/Primitives.tsx";
import {
  DECISION_ZH,
  labelAuditReason,
  labelCapability,
  labelRecordedBy,
  labelRequestedBy,
  labelSubject,
} from "../../i18n-labels.ts";
import { formatIso } from "../../utils/format.ts";

export interface AuditsSectionProps {
  readonly audits: readonly AuditRowDto[];
  readonly showTechIds: boolean;
}

export function AuditsSection(props: AuditsSectionProps): ReactNode {
  return (
    <div data-sf-cap="audits.view" className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <strong style={{ fontSize: 15 }}>
        安全审计日志（{props.audits.length} 条）
      </strong>
      <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 5, maxHeight: 260 }}>
        {props.audits.slice(0, 30).map((a) => (
          <div
            key={a.auditId}
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 3,
              fontSize: 13,
              padding: "7px 10px",
              borderRadius: 6,
              background: "var(--sf-surface-subtle)",
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", minWidth: 0, flex: 1 }}>
                <Badge tone={a.decision === "allow" ? "ok" : "danger"}>
                  {DECISION_ZH[a.decision] ?? a.decision}
                </Badge>
                <span>执行者：{labelSubject(a.actorKind, a.actorId)}</span>
                <strong>{labelCapability(a.action)}</strong>
                <span style={{ color: "var(--sf-ink-3)" }}>· {labelAuditReason(a.reason)}</span>
              </div>
              <span className="sf-mono" style={{ fontSize: 13, color: "var(--sf-ink-3)", whiteSpace: "nowrap", flexShrink: 0 }}>
                {formatIso(a.ts, "datetime")}
              </span>
            </div>
            {(a.onBehalfOf || a.recordedBy || a.delegationRef || props.showTechIds) && (
              <div style={{ display: "flex", gap: 10, flexWrap: "wrap", fontSize: 13, color: "var(--sf-ink-3)" }}>
                {a.onBehalfOf && <span>授权自：{labelRequestedBy(a.onBehalfOf)}</span>}
                {a.recordedBy && <span>记录来源：{labelRecordedBy(a.recordedBy)}</span>}
                {a.delegationRef && <span>授权编号：{a.delegationRef}</span>}
                {props.showTechIds && (
                  <span className="sf-mono">
                    [{a.actorKind}:{a.actorId} / {a.action}]
                  </span>
                )}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
