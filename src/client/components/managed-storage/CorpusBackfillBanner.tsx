import { BusyLabel } from "../BusyLabel.tsx";
/**
 * Shared Corpus Gap-Backfill Status Banner (`src/client/components/managed-storage/CorpusBackfillBanner.tsx`).
 *
 * Eliminates cross-page duplication between `EvolutionPage` (`compact` density) and
 * `SettingsPage` (`full` density), using serialized `usePolling` when active.
 */
import { type ReactNode } from "react";
import { superfishApi, type CorpusStorageOverviewDto } from "../../api.ts";
import { usePolling } from "../../hooks/usePolling.ts";
import { labelCorpusAdapter } from "../../i18n-labels.ts";
import { formatIso } from "../../utils/format.ts";
import { Badge, LinearProgressBar } from "../Primitives.tsx";

export interface CorpusBackfillBannerProps {
  readonly corpusOverview: CorpusStorageOverviewDto;
  readonly density: "compact" | "full";
  readonly updatedAt?: string | null;
  readonly triggerBusy?: boolean;
  readonly onTriggerBackfill?: () => Promise<void> | void;
  /** Enable built-in 1.5s serialized polling while `backfill.running` is true. */
  readonly pollWhenRunning?: boolean;
  readonly onPolledOverview?: (data: CorpusStorageOverviewDto, ts: string) => void;
}

export function CorpusBackfillBanner(props: CorpusBackfillBannerProps): ReactNode {
  const { corpusOverview, density } = props;
  const backfill = corpusOverview.backfill;

  usePolling(
    async () => {
      const res = await superfishApi.getCorpusOverview();
      if (res.ok) {
        props.onPolledOverview?.(res.data, res.ts || new Date().toISOString());
      }
    },
    {
      enabled: Boolean(props.pollWhenRunning && backfill.running && props.onPolledOverview),
      intervalMs: 1500,
    },
  );

  const pct =
    backfill.totalFiles > 0
      ? Math.min(100, Math.round((backfill.processedFiles / Math.max(1, backfill.totalFiles)) * 100))
      : 0;

  if (density === "compact") {
    return (
      <div
        style={{
          padding: "8px 10px",
          borderRadius: 8,
          background: "var(--sf-surface)",
          border: "1px solid var(--sf-border)",
          display: "flex",
          flexDirection: "column",
          gap: 6,
          fontSize: 13,
        }}
      >
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: 8,
            flexWrap: "wrap",
          }}
        >
          <span className="sf-num" style={{ color: "var(--sf-ink-2)" }}>
            实时收录：对话 <strong>{corpusOverview.dialogueSegments}</strong> 段 · 工具摘要{" "}
            <strong>{corpusOverview.toolSummarySegments}</strong> 段 · 会话{" "}
            <strong>{corpusOverview.totalSessions}</strong> 个 · L2 冷分卷{" "}
            <strong>{corpusOverview.coldVolumes.length}</strong> 个
          </span>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <Badge tone={backfill.running ? "accent" : "ok"}>
              {backfill.running
                ? `14 天断层补采中 ${backfill.processedFiles}/${backfill.totalFiles}`
                : "实时收录就绪"}
            </Badge>
            {props.onTriggerBackfill && (
              <button
                type="button"
                className="sf-btn"
                style={{ padding: "2px 8px", fontSize: 13 }}
                disabled={props.triggerBusy || backfill.running}
                onClick={() => void props.onTriggerBackfill?.()}
              >
                <BusyLabel busy={props.triggerBusy || backfill.running} pending="补采中…">立即补采</BusyLabel>
              </button>
            )}
          </div>
        </div>

        {backfill.running && backfill.totalFiles > 0 && (
          <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
            <LinearProgressBar percent={pct} height={5} tone="accent" />
            <div
              style={{
                fontSize: 13,
                color: "var(--sf-ink-3)",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {backfill.currentAdapter ? `当前来源：${labelCorpusAdapter(backfill.currentAdapter)} · ` : ""}
              新增 {backfill.totalSegmentsAdded} 段
              {backfill.currentFile ? ` · ${backfill.currentFile}` : ""}
            </div>
          </div>
        )}

        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: 6,
            fontSize: 13,
            color: "var(--sf-ink-3)",
            flexWrap: "wrap",
          }}
        >
          <span>
            {backfill.lastCompletedAt
              ? `最近补采完成：${formatIso(backfill.lastCompletedAt, "datetime")}`
              : "仅在启动延后或手动触发时做 14 天断层补采"}
          </span>
          {props.updatedAt && (
            <span className="sf-mono">
              实时同步：{formatIso(props.updatedAt, "time")}
            </span>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      style={{
        padding: "9px 12px",
        borderRadius: 8,
        background: backfill.running ? "var(--sf-accent-soft)" : "var(--sf-surface-subtle)",
        border: `1px solid ${backfill.running ? "var(--sf-accent-border)" : "var(--sf-border)"}`,
        display: "flex",
        flexDirection: "column",
        gap: 5,
        fontSize: 13,
      }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: 8,
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <Badge tone={backfill.running ? "accent" : "ok"}>
            {backfill.running ? "后台限流补采中" : "补采调度器就绪"}
          </Badge>
          <span className="sf-num">
            已扫描文件 {backfill.processedFiles} / {backfill.totalFiles} · 本轮新增{" "}
            {backfill.totalSegmentsAdded} 段
          </span>
        </div>
        {backfill.lastCompletedAt && (
          <span style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
            上次完成：{formatIso(backfill.lastCompletedAt, "datetime")}
          </span>
        )}
      </div>

      {backfill.running && backfill.totalFiles > 0 && (
        <LinearProgressBar percent={pct} height={6} tone="accent" />
      )}

      {backfill.currentFile && (
        <div
          className="sf-mono"
          style={{
            fontSize: 13,
            color: "var(--sf-ink-3)",
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
        >
          {backfill.currentAdapter ? `${labelCorpusAdapter(backfill.currentAdapter)} · ` : ""}
          {backfill.currentFile}
        </div>
      )}

      {backfill.lastError && (
        <div style={{ fontSize: 13, color: "var(--sf-danger)" }}>
          最近错误：{backfill.lastError}
        </div>
      )}
    </div>
  );
}
