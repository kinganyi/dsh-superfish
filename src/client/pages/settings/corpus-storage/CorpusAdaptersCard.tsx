import { BusyLabel } from "../../../components/BusyLabel.tsx";
/**
 * Storage Card 3: Multi-Host Realtime Corpus Adapters & Gap Backfill
 * (`src/client/pages/settings/corpus-storage/CorpusAdaptersCard.tsx`).
 */
import { useState, type ReactNode } from "react";
import {
  superfishApi,
  type CorpusAdapterIdDto,
  type CorpusStorageOverviewDto,
} from "../../../api.ts";
import { Badge } from "../../../components/Primitives.tsx";
import { CorpusBackfillBanner } from "../../../components/managed-storage/CorpusBackfillBanner.tsx";
import {
  CORPUS_ADAPTER_STATE_META,
  labelCorpusAdapter,
  labelCorpusChannelKind,
} from "../../../i18n-labels.ts";
import { formatIso } from "../../../utils/format.ts";

export interface CorpusAdaptersCardProps {
  readonly corpusInfo: CorpusStorageOverviewDto | null;
  readonly onCorpusInfoChange: (data: CorpusStorageOverviewDto) => void;
  readonly onRefreshStorage: () => Promise<void>;
  readonly onError: (err: { readonly code: string; readonly message: string } | null) => void;
  readonly onNotice: (msg: string | null) => void;
}

export function CorpusAdaptersCard(props: CorpusAdaptersCardProps): ReactNode {
  const { corpusInfo } = props;
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [editingAdapterId, setEditingAdapterId] = useState<CorpusAdapterIdDto | null>(null);
  const [adapterCustomPathsText, setAdapterCustomPathsText] = useState("");

  const triggerFullBackfill = async (adapterIds?: readonly CorpusAdapterIdDto[]): Promise<void> => {
    setBusyKey(adapterIds ? `backfill:${adapterIds[0]}` : "backfill:all");
    props.onError(null);
    const res = await superfishApi.triggerCorpusBackfill(adapterIds, { maxAgeDays: null });
    setBusyKey(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: `触发补采失败：${res.message}` });
      return;
    }
    props.onNotice(
      res.data.triggered
        ? "已触发后台限流全量补采，进度条将实时更新。"
        : res.data.skippedReason === "already_running"
          ? "后台补采已在运行中，请稍候查看实时进度。"
          : "补采检查完成。",
    );
    await props.onRefreshStorage();
  };

  const toggleAdapterEnabled = async (adapterId: CorpusAdapterIdDto, enabled: boolean): Promise<void> => {
    setBusyKey(`adapter:toggle:${adapterId}`);
    props.onError(null);
    const res = await superfishApi.updateCorpusAdapter(adapterId, { enabled });
    setBusyKey(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: `更新适配器状态失败：${res.message}` });
      return;
    }
    props.onNotice(`已${enabled ? "启用" : "停用"}「${labelCorpusAdapter(adapterId)}」语料采集。`);
    await props.onRefreshStorage();
  };

  const saveAdapterCustomPaths = async (adapterId: CorpusAdapterIdDto): Promise<void> => {
    setBusyKey(`adapter:paths:${adapterId}`);
    props.onError(null);
    const customPaths = adapterCustomPathsText
      .split(/[\r\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const res = await superfishApi.updateCorpusAdapter(adapterId, { customPaths });
    setBusyKey(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: `保存自定义路径失败：${res.message}` });
      return;
    }
    setEditingAdapterId(null);
    setAdapterCustomPathsText("");
    props.onNotice(`已保存「${labelCorpusAdapter(adapterId)}」自定义目录配置（共 ${customPaths.length} 个路径）。`);
    await props.onRefreshStorage();
  };

  return (
    <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <div>
          <strong style={{ fontSize: 15 }}>多宿主实时采集与断层补采</strong>
          <div style={{ fontSize: 13, color: "var(--sf-ink-3)", marginTop: 2 }}>
            统一收录 DSH、WorkBuddy、Antigravity、ZCode、Codex 与 Claude Code 对话流，独立线程批量写入不卡主进程。
          </div>
        </div>
        <button
          type="button"
          className="sf-btn sf-btn-primary"
          disabled={busyKey === "backfill:all" || corpusInfo?.backfill.running === true}
          onClick={() => void triggerFullBackfill()}
        >
          <BusyLabel busy={busyKey === "backfill:all" || corpusInfo?.backfill.running} pending="全量补采运行中…">立即全量补采</BusyLabel>
        </button>
      </div>

      {corpusInfo && (
        <CorpusBackfillBanner
          corpusOverview={corpusInfo}
          density="full"
          pollWhenRunning
          onPolledOverview={(data) => props.onCorpusInfoChange(data)}
        />
      )}

      {!corpusInfo || corpusInfo.adapters.length === 0 ? (
        <div style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
          暂未检测到已挂载的语料采集适配器。
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {corpusInfo.adapters.map((a) => {
            const st = CORPUS_ADAPTER_STATE_META[a.status] ?? { label: a.status, tone: "neutral" as const };
            const isEditingPath = editingAdapterId === a.adapterId;
            return (
              <div
                key={a.adapterId}
                style={{
                  padding: "10px 12px",
                  borderRadius: 9,
                  background: "var(--sf-surface-subtle)",
                  border: "1px solid var(--sf-border)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <strong style={{ fontSize: 13 }}>{labelCorpusAdapter(a.adapterId)}</strong>
                    <Badge tone="neutral">{labelCorpusChannelKind(a.channelKind)}</Badge>
                    <Badge tone={a.enabled ? st.tone : "neutral"}>
                      {a.enabled ? st.label : "已停用"}
                    </Badge>
                    {a.degradedCount > 0 && (
                      <Badge tone="warn">降级 {a.degradedCount} 条</Badge>
                    )}
                  </div>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    <button
                      type="button"
                      className="sf-btn"
                      style={{ fontSize: 13, padding: "3px 8px" }}
                      disabled={busyKey === `backfill:${a.adapterId}` || corpusInfo.backfill.running}
                      onClick={() => void triggerFullBackfill([a.adapterId])}
                    >
                      单独补采
                    </button>
                    <button
                      type="button"
                      className="sf-btn"
                      style={{ fontSize: 13, padding: "3px 8px" }}
                      onClick={() => {
                        if (isEditingPath) {
                          setEditingAdapterId(null);
                        } else {
                          setEditingAdapterId(a.adapterId);
                          setAdapterCustomPathsText(a.detectedPaths.join("\n"));
                        }
                      }}
                    >
                      {isEditingPath ? "收起路径配置" : "自定义路径"}
                    </button>
                    <button
                      type="button"
                      className={`sf-btn ${a.enabled ? "" : "sf-btn-primary"}`}
                      style={{ fontSize: 13, padding: "3px 8px" }}
                      disabled={busyKey === `adapter:toggle:${a.adapterId}`}
                      onClick={() => void toggleAdapterEnabled(a.adapterId, !a.enabled)}
                    >
                      {a.enabled ? "停用" : "启用"}
                    </button>
                  </div>
                </div>

                <div className="sf-num" style={{ display: "flex", gap: 12, flexWrap: "wrap", fontSize: 13, color: "var(--sf-ink-2)" }}>
                  <span>已追踪会话：{a.sessionsTracked}</span>
                  <span>已入库段数：{a.segmentsIngested}</span>
                  <span>最近同步：{formatIso(a.lastSyncAt, "datetime", "尚未同步")}</span>
                </div>

                <div className="sf-mono" style={{ fontSize: 13, color: "var(--sf-ink-3)", wordBreak: "break-all" }}>
                  探测路径：{a.detectedPaths.length > 0 ? a.detectedPaths.join("；") : "未探测到默认日志目录"}
                </div>

                {a.lastError && (
                  <div style={{ fontSize: 13, color: "var(--sf-danger)" }}>
                    最近异常：{a.lastError}
                  </div>
                )}

                {isEditingPath && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 2 }}>
                    <textarea
                      className="sf-textarea"
                      rows={2}
                      value={adapterCustomPathsText}
                      onChange={(e) => setAdapterCustomPathsText(e.target.value)}
                      placeholder="每行或逗号分隔一个日志目录绝对路径，留空恢复自动探测"
                    />
                    <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
                      <button type="button" className="sf-btn" onClick={() => setEditingAdapterId(null)}>
                        取消
                      </button>
                      <button
                        type="button"
                        className="sf-btn sf-btn-primary"
                        disabled={busyKey === `adapter:paths:${a.adapterId}`}
                        onClick={() => void saveAdapterCustomPaths(a.adapterId)}
                      >
                        <BusyLabel busy={busyKey === `adapter:paths:${a.adapterId}`} pending="保存中…">保存自定义路径</BusyLabel>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
