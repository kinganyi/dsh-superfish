import { BusyLabel } from "../../../components/BusyLabel.tsx";
/**
 * 存储 · 存储分层与容量管理
 * (`src/client/pages/settings/corpus-storage/StorageTieringCard.tsx`).
 */
import { useEffect, useState, type ReactNode } from "react";
import { superfishApi, type CorpusStorageOverviewDto } from "../../../api.ts";
import { Badge, LinearProgressBar } from "../../../components/Primitives.tsx";
import { CORPUS_VOLUME_STATUS_META } from "../../../i18n-labels.ts";
import { BYTES_PER_MB, formatBytes, formatIso } from "../../../utils/format.ts";
import { SfButton } from "../../../components/ui/SfButton.tsx";
import { SfInput } from "../../../components/ui/SfInput.tsx";

export interface StorageTieringCardProps {
  readonly corpusInfo: CorpusStorageOverviewDto | null;
  readonly onRefreshStorage: () => Promise<void>;
  readonly onError: (err: { readonly code: string; readonly message: string } | null) => void;
  readonly onNotice: (msg: string | null) => void;
}

export function StorageTieringCard(props: StorageTieringCardProps): ReactNode {
  const { corpusInfo } = props;
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [hotRetentionDaysInput, setHotRetentionDaysInput] = useState("180");
  const [hotMaxMbInput, setHotMaxMbInput] = useState("1536");
  const [toolRetentionDaysInput, setToolRetentionDaysInput] = useState("90");
  const [includeReasoningInput, setIncludeReasoningInput] = useState(false);

  useEffect(() => {
    if (!corpusInfo) return;
    setHotRetentionDaysInput(String(corpusInfo.tieringConfig.hotRetentionDays));
    setHotMaxMbInput(String(Math.max(16, Math.round(corpusInfo.tieringConfig.hotMaxBytes / BYTES_PER_MB))));
    setToolRetentionDaysInput(String(corpusInfo.tieringConfig.toolSummaryRetentionDays));
    setIncludeReasoningInput(corpusInfo.tieringConfig.includeReasoning);
  }, [corpusInfo]);

  const saveTieringConfig = async (): Promise<void> => {
    setBusyKey("tiering:save");
    props.onError(null);
    const hotRetentionDays = Math.max(7, Math.min(3650, Math.trunc(Number(hotRetentionDaysInput) || 180)));
    const hotMaxMb = Math.max(16, Math.trunc(Number(hotMaxMbInput) || 1536));
    const toolSummaryRetentionDays = Math.max(1, Math.min(3650, Math.trunc(Number(toolRetentionDaysInput) || 90)));
    const res = await superfishApi.updateCorpusTiering({
      action: "save",
      hotRetentionDays,
      hotMaxBytes: hotMaxMb * BYTES_PER_MB,
      toolSummaryRetentionDays,
      includeReasoning: includeReasoningInput,
    });
    setBusyKey(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: `保存存储设置失败：${res.message}` });
      return;
    }
    props.onNotice("存储分层设置已保存。");
    await props.onRefreshStorage();
  };

  const runTieringAction = async (action: "fold_tools" | "roll_volume"): Promise<void> => {
    setBusyKey(`tiering:${action}`);
    props.onError(null);
    const res =
      action === "fold_tools"
        ? await superfishApi.updateCorpusTiering({
            action: "fold_tools",
            toolSummaryRetentionDays: Math.max(1, Math.trunc(Number(toolRetentionDaysInput) || 90)),
          })
        : await superfishApi.updateCorpusTiering({ action: "roll_volume", force: false });
    setBusyKey(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: `操作失败：${res.message}` });
      return;
    }
    if ("action" in res.data && res.data.action === "fold_tools") {
      props.onNotice(`已清理 ${res.data.result.segmentsDeleted} 条超期工具日志。`);
    } else if ("action" in res.data && res.data.action === "roll_volume") {
      const r = res.data.result;
      props.onNotice(
        r.rolled
          ? `已归档 ${r.sessionsMoved} 个会话、${r.segmentsMoved} 条对话。`
          : r.reason === "no_sessions_available"
            ? "暂无可归档的会话。"
            : "尚未超出保留期限或容量上限，无需归档。",
      );
    }
    await props.onRefreshStorage();
  };

  return (
    <div data-sf-cap="storage.tiering" data-setting-anchor="storage-tiering" className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <div>
          <strong style={{ fontSize: "var(--sf-font-body, 15px)" }}>存储分层与容量管理</strong>
          <div style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)", marginTop: 4 }}>
            近期对话保存在活跃库；超期工具日志自动压缩，历史对话按期限或容量归档。
          </div>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <SfButton
            type="button"

            disabled={busyKey === "tiering:fold_tools"}
            onClick={() => void runTieringAction("fold_tools")}
          >
            <BusyLabel busy={busyKey === "tiering:fold_tools"} pending="清理中…">清理超期日志</BusyLabel>
          </SfButton>
          <SfButton
            type="button"

            disabled={busyKey === "tiering:roll_volume"}
            onClick={() => void runTieringAction("roll_volume")}
          >
            <BusyLabel busy={busyKey === "tiering:roll_volume"} pending="归档中…">立即归档</BusyLabel>
          </SfButton>
        </div>
      </div>

      {corpusInfo && (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap", fontSize: "var(--sf-font-body, 15px)" }}>
            <span className="sf-num">
              <strong>活跃库占用：</strong>
              {formatBytes(corpusInfo.hotDbBytes)} / {formatBytes(corpusInfo.hotMaxBytes)}（
              {Math.min(100, Math.round(corpusInfo.hotUsageRatio * 100))}%）
            </span>
            <span className="sf-num" style={{ color: "var(--sf-ink-2)" }}>
              对话段 <strong>{corpusInfo.dialogueSegments}</strong> · 工具日志段{" "}
              <strong>{corpusInfo.toolSummarySegments}</strong> · 总会话{" "}
              <strong>{corpusInfo.totalSessions}</strong>
            </span>
          </div>
          <LinearProgressBar
            percent={corpusInfo.hotUsageRatio * 100}
            minPercent={2}
            height={8}
            tone={
              corpusInfo.hotUsageRatio >= 0.9
                ? "danger"
                : corpusInfo.hotUsageRatio >= 0.75
                  ? "warn"
                  : "accent"
            }
          />
        </div>
      )}

      <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "flex-end" }}>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)" }}>
          活跃库保留天数
          <SfInput

            type="number"
            min={7}
            max={3650}
            style={{ width: 145 }}
            value={hotRetentionDaysInput}
            onChange={(e) => setHotRetentionDaysInput(e.target.value)}
          />
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)" }}>
          活跃库容量上限（MB）
          <SfInput

            type="number"
            min={16}
            style={{ width: 165 }}
            value={hotMaxMbInput}
            onChange={(e) => setHotMaxMbInput(e.target.value)}
          />
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)" }}>
          工具日志保留天数
          <SfInput

            type="number"
            min={1}
            max={3650}
            style={{ width: 160 }}
            value={toolRetentionDaysInput}
            onChange={(e) => setToolRetentionDaysInput(e.target.value)}
          />
        </label>
        <label style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)", paddingBottom: 8, cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={includeReasoningInput}
            onChange={(e) => setIncludeReasoningInput(e.target.checked)}
          />
          收录模型思考过程
        </label>
        <SfButton variant="primary"
          type="button"

          disabled={busyKey === "tiering:save"}
          onClick={() => void saveTieringConfig()}
        >
          <BusyLabel busy={busyKey === "tiering:save"} pending="保存中…">保存设置</BusyLabel>
        </SfButton>
      </div>

      <div style={{ borderTop: "1px solid var(--sf-border)", paddingTop: 12, display: "flex", flexDirection: "column", gap: 8 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
          <strong style={{ fontSize: "var(--sf-font-body, 15px)" }}>
            历史归档分卷（{corpusInfo?.coldVolumes.length ?? 0} 个）
          </strong>
          {(corpusInfo?.missingVolumesCount ?? 0) > 0 && (
            <Badge tone="warn">缺失 {corpusInfo!.missingVolumesCount} 个</Badge>
          )}
        </div>
        {!corpusInfo || corpusInfo.coldVolumes.length === 0 ? (
          <div style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)" }}>
            暂无历史归档分卷。
          </div>
        ) : (
          <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: 190 }}>
            {corpusInfo.coldVolumes.map((vol) => {
              const st = CORPUS_VOLUME_STATUS_META[vol.status] ?? { label: vol.status, tone: "neutral" as const };
              return (
                <div
                  key={vol.volumeId}
                  style={{
                    padding: "8px 12px",
                    borderRadius: 8,
                    background: "var(--sf-surface-subtle)",
                    border: "1px solid var(--sf-border)",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: 12,
                    flexWrap: "wrap",
                    fontSize: "var(--sf-font-body, 15px)",
                  }}
                >
                  <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0, flex: 1 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <strong>{vol.label || vol.fileName}</strong>
                      <Badge tone={st.tone}>{st.label}</Badge>
                      <span className="sf-mono" style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)" }}>{vol.fileName}</span>
                    </div>
                    <div style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)" }}>
                      对话时间：{formatIso(vol.minOccurredAt, "date")} ~ {formatIso(vol.maxOccurredAt, "date")}
                      {" · "}归档于 {formatIso(vol.sealedAt, "minute")}
                    </div>
                  </div>
                  <span className="sf-num" style={{ color: "var(--sf-ink-2)", whiteSpace: "nowrap" }}>
                    {vol.sessionCount} 个会话 · {vol.segmentCount} 条对话 · {formatBytes(vol.sizeBytes)}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
