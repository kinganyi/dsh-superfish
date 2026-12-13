/**
 * Progress visualization bars for Projects & Streams (`src/client/pages/projects/ProgressBars.tsx`).
 */
import type { ReactNode } from "react";
import type { HonestProgressDto, TimelineMeasureDto } from "../../api.ts";

export function HonestProgressBar(props: {
  readonly progress: HonestProgressDto;
  readonly compact?: boolean;
}): ReactNode {
  const { progress } = props;
  const pct = progress.fraction === null ? 0 : Math.round(progress.fraction * 100);
  const donePct = progress.totalLeaves > 0 ? (progress.doneLeaves / progress.totalLeaves) * 100 : 0;
  const activePct = progress.totalLeaves > 0 ? (progress.activeLeaves / progress.totalLeaves) * 100 : 0;
  const blockedPct = progress.totalLeaves > 0 ? (progress.blockedLeaves / progress.totalLeaves) * 100 : 0;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <div
        style={{
          height: props.compact ? 6 : 7,
          borderRadius: 999,
          overflow: "hidden",
          display: "flex",
          background: "var(--sf-bg)",
          border: "1px solid var(--sf-border)",
        }}
      >
        {progress.state !== "not_started" && (
          <>
            {donePct > 0 && <div style={{ width: `${donePct}%`, background: "var(--sf-ok)" }} />}
            {activePct > 0 && <div style={{ width: `${activePct}%`, background: "var(--sf-accent)" }} />}
            {blockedPct > 0 && <div style={{ width: `${blockedPct}%`, background: "var(--sf-danger)" }} />}
            {donePct === 0 && activePct === 0 && blockedPct === 0 && pct > 0 && (
              <div style={{ width: `${pct}%`, background: "var(--sf-ok)" }} />
            )}
          </>
        )}
      </div>
      {!props.compact && (
        <div className="sf-num" style={{ display: "flex", gap: 10, fontSize: 11.5, color: "var(--sf-ink-3)", flexWrap: "wrap" }}>
          <span>{progress.label}</span>
          {progress.totalLeaves > 0 && (
            <span>完成 {progress.doneLeaves}/{progress.totalLeaves}</span>
          )}
          {progress.activeLeaves > 0 && <span style={{ color: "var(--sf-accent)" }}>进行中 {progress.activeLeaves}</span>}
          {progress.blockedLeaves > 0 && <span style={{ color: "var(--sf-danger)" }}>阻塞 {progress.blockedLeaves}</span>}
        </div>
      )}
    </div>
  );
}

export function TimelineBar(props: { readonly metrics: TimelineMeasureDto }): ReactNode {
  const { parts, progress, totalLeaves } = props.metrics;
  const pct = Math.round(progress * 100);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <div
        style={{
          height: 6,
          borderRadius: 999,
          overflow: "hidden",
          display: "flex",
          background: "var(--sf-bg)",
          border: "1px solid var(--sf-border)",
        }}
      >
        {parts.done.fraction > 0 && <div style={{ width: `${parts.done.fraction * 100}%`, background: "var(--sf-ok)" }} />}
        {parts.active.fraction > 0 && <div style={{ width: `${parts.active.fraction * 100}%`, background: "var(--sf-accent)" }} />}
        {parts.blocked.fraction > 0 && <div style={{ width: `${parts.blocked.fraction * 100}%`, background: "var(--sf-danger)" }} />}
      </div>
      <div className="sf-num" style={{ display: "flex", gap: 10, fontSize: 11.5, color: "var(--sf-ink-3)", flexWrap: "wrap" }}>
        <span>进度 {pct}%</span>
        <span>完成 {parts.done.leaves}/{totalLeaves}</span>
        {parts.active.leaves > 0 && <span style={{ color: "var(--sf-accent)" }}>进行中 {parts.active.leaves}</span>}
        {parts.blocked.leaves > 0 && <span style={{ color: "var(--sf-danger)" }}>阻塞 {parts.blocked.leaves}</span>}
      </div>
    </div>
  );
}
