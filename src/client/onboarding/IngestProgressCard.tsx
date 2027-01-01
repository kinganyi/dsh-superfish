/**
 * Cold-start B components:
 * - `<IngestProgressCard>` (`runId`, `apiBase?`, `initialPollMs?`): real polling, pause/resume,
 *   file detail breakdown, two-column note/memory preview confirm with selected ids only,
 *   batch rollback, collapsible privacy & prompt-injection report.
 * - `<DirectoryIngestModal>`: directory selection modal (synthetic preset + allowlist input) -> start run -> mounts progress card.
 *
 * Every button & root click handler calls `e.stopPropagation()` so host `CommandNodeView`
 * outer fold/expand handlers never intercept card clicks.
 * All untrusted file excerpts/injection strings render ONLY as React text children (never innerHTML).
 */
import { useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactElement } from "react";
import { apiGet, apiPost } from "../agent/api.ts";
import { SfLoading } from "../components/SfLoading.tsx";
import { SfDialog } from "../components/ui/SfDialog.tsx";
import { useSuperfishNavigator } from "../platform/navigator.ts";
import { ONBOARDING_CSS } from "./styles.ts";
import type {
  IngestFileDetail,
  IngestMemoryPreview,
  IngestNotePreview,
  IngestRunStatusData,
} from "./types.ts";

export interface IngestProgressCardProps {
  readonly runId: string;
  readonly apiBase?: string;
  readonly initialPollMs?: number;
  readonly onOpenLibrary?: (url?: string) => void;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function num(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function stopAndRun(e: ReactMouseEvent<HTMLElement>, fn: () => void): void {
  e.stopPropagation();
  fn();
}

interface CardStatus extends IngestRunStatusData {
  readonly skippedStaleIds?: readonly string[];
  readonly rejectedCount?: number;
}

function normalizeStatus(raw: unknown, runId: string, prev: CardStatus | null): CardStatus | null {
  if (!raw || typeof raw !== "object") return prev;
  const r = raw as Record<string, unknown>;
  const p: CardStatus = prev ?? { runId, status: "running" };
  return {
    runId: typeof r["runId"] === "string" ? r["runId"] : runId,
    status: typeof r["status"] === "string" ? r["status"] : p.status,
    directoryName: typeof r["directoryName"] === "string" ? r["directoryName"] : p.directoryName,
    totalFiles: num(r["totalFiles"], num(p.totalFiles, 0)),
    skippedCount: num(r["skippedCount"], num(p.skippedCount, 0)),
    pendingFiles: num(r["pendingFiles"], num(p.pendingFiles, 0)),
    processedCount: num(r["processedCount"], num(p.processedCount, 0)),
    stageLabel: typeof r["stageLabel"] === "string" ? r["stageLabel"] : p.stageLabel,
    progressPercent: typeof r["progressPercent"] === "number" ? r["progressPercent"] : num(p.progressPercent, 0),
    usedTokens: num(r["usedTokens"], num(p.usedTokens, 0)),
    maxTokens: num(r["maxTokens"], num(p.maxTokens, 100000)),
    notesPreview: Array.isArray(r["notesPreview"]) ? (r["notesPreview"] as IngestNotePreview[]) : p.notesPreview,
    memoryPreview: Array.isArray(r["memoryPreview"]) ? (r["memoryPreview"] as IngestMemoryPreview[]) : p.memoryPreview,
    files: Array.isArray(r["files"]) ? (r["files"] as IngestFileDetail[]) : p.files,
    fileDetails: Array.isArray(r["fileDetails"]) ? (r["fileDetails"] as IngestFileDetail[]) : p.fileDetails,
    skipReasons: Array.isArray(r["skipReasons"]) ? (r["skipReasons"] as IngestRunStatusData["skipReasons"]) : p.skipReasons,
    privacyReport: r["privacyReport"] && typeof r["privacyReport"] === "object"
      ? (r["privacyReport"] as IngestRunStatusData["privacyReport"])
      : p.privacyReport,
    importBatchId: typeof r["importBatchId"] === "string" ? r["importBatchId"] : p.importBatchId,
    importedDocsCount: typeof r["importedDocsCount"] === "number" ? r["importedDocsCount"] : p.importedDocsCount,
    importedMemoryCount: typeof r["importedMemoryCount"] === "number" ? r["importedMemoryCount"] : p.importedMemoryCount,
    skippedStaleIds: Array.isArray(r["skippedStaleIds"]) ? r["skippedStaleIds"].filter((id) => typeof id === "string") : undefined,
    rejectedCount: Array.isArray(r["rejected"]) ? r["rejected"].length : 0,
    libraryUrl: typeof r["libraryUrl"] === "string" ? r["libraryUrl"] : p.libraryUrl,
    injectionSampleText: typeof r["injectionSampleText"] === "string" ? r["injectionSampleText"] : p.injectionSampleText,
  };
}

function statusBadgeText(status: string): string {
  switch (status) {
    case "running": return "整理中";
    case "paused": return "已暂停";
    case "ready_for_confirm": return "待你确认入库";
    case "completed": return "已完成";
    case "rolled_back": return "已撤销";
    case "budget_stopped": return "已达预算上限";
    default: return status;
  }
}

function fileStatusLabel(f: IngestFileDetail): string {
  const st = f.status ?? "";
  const rawReason = f.reason ?? f.skipReason ?? "";
  if (st === "skipped_large_media" || rawReason.includes("视频")) {
    return rawReason ? `大视频已跳过（${rawReason}）` : "大视频已跳过";
  }
  if (st === "skipped_blacklist" || rawReason.includes("黑名单") || rawReason.includes(".git") || rawReason.includes("node_modules")) {
    return rawReason ? `黑名单跳过（${rawReason}）` : "黑名单已跳过";
  }
  if (st === "redacted") return rawReason ? `含敏感信息已脱敏（${rawReason}）` : "含敏感信息已脱敏";
  if (rawReason) return rawReason;
  if (st === "pending") return "待整理";
  if (st === "done" || st === "completed") return "已整理";
  return st || "已读取";
}

export function IngestProgressCard(props: IngestProgressCardProps): ReactElement {
  const { runId, apiBase } = props;
  const navigator = useSuperfishNavigator();

  const [data, setData] = useState<CardStatus | null>(null);
  const dataRef = useRef<CardStatus | null>(null);
  const [showDetails, setShowDetails] = useState(false);
  const [privacyOpen, setPrivacyOpen] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [pollEpoch, setPollEpoch] = useState(0);
  const [actionError, setActionError] = useState("");

  const [noteOverrides, setNoteOverrides] = useState<Record<string, boolean>>({});
  const [memoryOverrides, setMemoryOverrides] = useState<Record<string, boolean>>({});
  const [expandedNoteId, setExpandedNoteId] = useState<string | null>(null);

  const commitData = useCallback((next: CardStatus | null): void => {
    dataRef.current = next;
    setData(next);
  }, []);

  // Initial + interval polling; stops once run reaches completed/rolled_back.
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const interval = Math.max(100, props.initialPollMs ?? 800);

    const finished = (): boolean => stopped || dataRef.current?.status === "completed" || dataRef.current?.status === "rolled_back";
    const tick = async (): Promise<void> => {
      if (finished()) return;
      try {
        const raw = await apiGet<unknown>(apiBase, `/ingest/runs/status?runId=${encodeURIComponent(runId)}`);
        // A poll started before confirmation must not overwrite its result or skipped IDs.
        if (finished()) return;
        commitData(normalizeStatus(raw, runId, dataRef.current));
      } catch {
        if (stopped) return;
      }
      if (!finished()) {
        timer = setTimeout(() => {
          void tick();
        }, interval);
      }
    };
    void tick();

    return () => {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [runId, apiBase, props.initialPollMs, pollEpoch, commitData]);

  const postAction = async (action: string, path: string): Promise<Record<string, unknown> | null> => {
    if (busyAction) return null;
    setBusyAction(action);
    setActionError("");
    try {
      const res = await apiPost<Record<string, unknown>>(apiBase, path, { runId });
      return res && typeof res === "object" ? res : {};
    } catch {
      setActionError("操作暂时没有完成，请稍后再试。");
      return null;
    } finally {
      setBusyAction(null);
    }
  };

  const handlePause = (): void => {
    void (async () => {
      const res = await postAction("pause", "/ingest/runs/pause");
      if (!res) return;
      commitData(normalizeStatus({ ...res, status: typeof res["status"] === "string" ? res["status"] : "paused" }, runId, dataRef.current));
    })();
  };

  const handleResume = (): void => {
    void (async () => {
      const res = await postAction("resume", "/ingest/runs/resume");
      if (!res) return;
      commitData(normalizeStatus({ ...res, status: typeof res["status"] === "string" ? res["status"] : "running" }, runId, dataRef.current));
      setPollEpoch((n) => n + 1);
    })();
  };

  const notesPreview = data?.notesPreview ?? [];
  const memoryPreview = data?.memoryPreview ?? [];
  const isNoteSelected = (n: IngestNotePreview): boolean =>
    n.id in noteOverrides ? Boolean(noteOverrides[n.id]) : n.selected !== false;
  const isMemorySelected = (m: IngestMemoryPreview): boolean =>
    m.id in memoryOverrides ? Boolean(memoryOverrides[m.id]) : m.selected !== false;

  const handleConfirmIngest = async (): Promise<void> => {
    if (busyAction) return;
    setBusyAction("confirm");
    setActionError("");
    const selectedNoteIds = notesPreview.filter((n) => isNoteSelected(n)).map((n) => n.id);
    const selectedMemoryIds = memoryPreview.filter((m) => isMemorySelected(m)).map((m) => m.id);
    try {
      const res = await apiPost<Record<string, unknown>>(apiBase, "/ingest/runs/confirm", {
        runId,
        selectedNoteIds,
        selectedMemoryIds,
      });
      const r = asRecord(res) ?? {};
      const docs = typeof r["importedDocsCount"] === "number" ? r["importedDocsCount"] : selectedNoteIds.length;
      const mems = typeof r["importedMemoryCount"] === "number" ? r["importedMemoryCount"] : selectedMemoryIds.length;
      commitData(normalizeStatus({
        ...r,
        status: "completed",
        importedDocsCount: docs,
        importedMemoryCount: mems,
      }, runId, dataRef.current));
      setPreviewOpen(false);
    } catch {
      setActionError("入库没有成功，请检查网络后再点一次；预览勾选已为你保留。");
    } finally {
      setBusyAction(null);
    }
  };

  const handleRollback = (): void => {
    void (async () => {
      if (busyAction) return;
      setBusyAction("rollback");
      setActionError("");
      try {
        const res = await apiPost<Record<string, unknown>>(apiBase, "/ingest/runs/rollback", { runId });
        commitData(normalizeStatus({
          ...(asRecord(res) ?? {}),
          status: "rolled_back",
        }, runId, dataRef.current));
      } catch {
        setActionError("撤销暂时没有完成，请再点一次。");
      } finally {
        setBusyAction(null);
      }
    })();
  };

  const status = data?.status ?? "running";
  const pct = Math.max(0, Math.min(100, num(data?.progressPercent, status === "completed" ? 100 : 0)));
  const usedTokens = num(data?.usedTokens, 0);
  const maxTokens = num(data?.maxTokens, 100000);
  const filesList = data?.files ?? data?.fileDetails ?? [];
  const skipReasons = data?.skipReasons ?? [];
  const staleCount = data?.skippedStaleIds?.length ?? 0;
  const allStale = staleCount > 0 && data?.importedDocsCount === 0 && data.importedMemoryCount === 0 && !data.rejectedCount;
  const pr = data?.privacyReport;
  const reportReady = status === "ready_for_confirm";
  const canOpenPreview = reportReady || notesPreview.length > 0;

  const openLibrary = (): void => {
    if (props.onOpenLibrary) {
      props.onOpenLibrary(data?.libraryUrl);
      return;
    }
    try {
      navigator.navigate({ type: "library-shelf", segment: "docs" });
    } catch {
      // Navigator optional.
    }
  };

  return (
    <div
      className="sf-ingest-card"
      data-testid="ingest-progress-card"
      data-status={status}
      onClick={(e) => e.stopPropagation()}
    >
      <style>{ONBOARDING_CSS}</style>

      <div className="sf-ingest-head">
        <span className="sf-ingest-title">目录初建 · {data?.directoryName || <SfLoading label="正在读取目录…" variant="compact" />}</span>
        <span className={`sf-badge${status === "ready_for_confirm" ? " sf-badge-accent" : ""}`} data-testid="ingest-status-badge">
          {statusBadgeText(status)}
        </span>
      </div>

      <div className="sf-ingest-metrics" data-testid="ingest-metrics">
        <span>总文件 {num(data?.totalFiles, 0)}</span>
        <span>已过滤跳过 {num(data?.skippedCount, 0)}</span>
        <span>待整理 {num(data?.pendingFiles, 0)}</span>
        <span>已处理 {num(data?.processedCount, 0)}</span>
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <div style={{ display: "flex", justifyContent: "space-between", gap: 12, alignItems: "baseline" }}>
          <span className="sf-muted" data-testid="ingest-stage-label" style={{ fontSize: 16, color: "var(--sf-ink-2, #3d4f5b)" }}>
            {status === "completed" && staleCount > 0
              ? "本批确认已结束"
              : data?.stageLabel || (status === "paused" ? "已暂停，点继续从断点接着整理" : "本地读取与脱敏")}
          </span>
          <span className="sf-muted">{Math.round(pct)}%</span>
        </div>
        <div
          className="sf-progress-track"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(pct)}
          data-testid="ingest-progressbar"
        >
          <div className="sf-progress-fill" data-testid="ingest-progressbar-fill" style={{ width: `${String(pct)}%` }} />
        </div>
        <span className="sf-muted" data-testid="ingest-token-text">
          已用 {usedTokens} / 预算上限 {maxTokens}
        </span>
      </div>

      {status === "completed" ? (
        <div className="sf-ob-report" data-testid="ingest-completed-box" role="status">
          <strong data-testid="ingest-completed-text">
            已完成 · {num(data?.importedDocsCount, 0)} 篇知识已入书房 · {num(data?.importedMemoryCount, 0)} 条记忆已生效
          </strong>
          {staleCount > 0 ? (
            <span data-testid="ingest-skipped-stale" style={{ fontSize: 16 }}>
              {allStale
                ? `所选 ${staleCount} 项均已失效，已全部跳过，本次未导入。`
                : `另有 ${staleCount} 项已失效，已跳过未导入。`}
            </span>
          ) : null}
          <div className="sf-ingest-actions">
            <button
              type="button"
              className="sf-btn sf-btn-primary sf-btn-sm"
              data-testid="ingest-open-library-btn"
              onClick={(e) => stopAndRun(e, openLibrary)}
            >
              去书房看看
            </button>
            <button
              type="button"
              className="sf-btn sf-btn-danger sf-btn-sm"
              data-testid="ingest-rollback-btn"
              disabled={busyAction === "rollback"}
              onClick={(e) => stopAndRun(e, handleRollback)}
            >
              整批撤销这次入库
            </button>
          </div>
        </div>
      ) : null}

      {status === "rolled_back" ? (
        <div className="sf-ob-report" data-testid="ingest-rolled-back-box" role="status">
          <strong>已撤销本次入库</strong>
          <span>本次入库批次已精确回滚，只撤销了这一批刚入的书房草稿与记忆，批次外的已有内容未受影响。</span>
        </div>
      ) : null}

      {status !== "completed" && status !== "rolled_back" ? (
        <div className="sf-ingest-actions">
          <button
            type="button"
            className="sf-btn sf-btn-sm"
            data-testid="ingest-pause-btn"
            disabled={busyAction === "pause"}
            onClick={(e) => stopAndRun(e, handlePause)}
          >
            暂停
          </button>
          <button
            type="button"
            className="sf-btn sf-btn-sm"
            data-testid="ingest-resume-btn"
            disabled={busyAction === "resume"}
            onClick={(e) => stopAndRun(e, handleResume)}
          >
            继续
          </button>
          <button
            type="button"
            className="sf-btn sf-btn-sm"
            aria-expanded={showDetails}
            data-testid="ingest-details-btn"
            onClick={(e) => stopAndRun(e, () => setShowDetails((v) => !v))}
          >
            查看明细
          </button>
          <button
            type="button"
            className={`sf-btn sf-btn-sm${reportReady ? " sf-btn-primary" : ""}`}
            data-testid="ingest-open-preview-btn"
            data-highlighted={reportReady ? "true" : "false"}
            disabled={!canOpenPreview}
            onClick={(e) => stopAndRun(e, () => setPreviewOpen(true))}
          >
            预览并确认入库
          </button>
        </div>
      ) : null}

      {status === "completed" ? (
        <div className="sf-ingest-actions">
          <button
            type="button"
            className="sf-btn sf-btn-sm"
            aria-expanded={showDetails}
            data-testid="ingest-details-btn-done"
            onClick={(e) => stopAndRun(e, () => setShowDetails((v) => !v))}
          >
            查看明细
          </button>
        </div>
      ) : null}

      {showDetails ? (
        <div className="sf-file-detail-list" data-testid="ingest-file-details">
          {filesList.length === 0 && skipReasons.length === 0 ? (
            <div className="sf-muted">按策略自动跳过超大视频与黑名单目录文件，并在整理阶段列出每个文件的跳过原因。</div>
          ) : null}
          {filesList.map((f, idx) => (
            <div key={`${f.name}-${String(idx)}`} className="sf-file-detail-row" data-file-status={f.status ?? ""}>
              <span>{f.name}{f.sizeText ? `（${f.sizeText}）` : ""}</span>
              <span className="sf-badge">{fileStatusLabel(f)}</span>
            </div>
          ))}
          {skipReasons.map((sr, idx) => (
            <div key={`sr-${String(idx)}`} className="sf-file-detail-row">
              <span>{sr.reason}</span>
              <span className="sf-badge">{String(sr.count)} 个</span>
            </div>
          ))}
        </div>
      ) : null}

      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <div>
          <button
            type="button"
            className="sf-btn sf-btn-ghost sf-btn-sm"
            aria-expanded={privacyOpen}
            data-testid="privacy-report-btn"
            onClick={(e) => stopAndRun(e, () => setPrivacyOpen((v) => !v))}
          >
            隐私保护报告
          </button>
        </div>
        {privacyOpen ? (
          <div className="sf-privacy-panel" data-testid="privacy-report-panel">
            <div>脱敏拦截处数：{num(pr?.redactedCount, 0)} 处{pr?.secretFilesRedacted !== undefined ? `（含敏感信息文件 ${String(pr.secretFilesRedacted)} 个已脱敏）` : ""}</div>
            <div>过滤碎片数：{num(pr?.filteredSubagentCount, 0)} 条</div>
            <div>黑名单跳过数：{num(pr?.blacklistSkippedCount, 0)} 个文件</div>
            <div data-testid="privacy-injection-conclusion">
              外部文件只当纯文本读取，已拦截其中伪装指令
            </div>
            <div data-testid="privacy-no-overreach-note">
              未越权访问：只读取你授权的目录内文件，绝不读取目录外路径，也不执行文件里夹带的任何命令。
            </div>
            {typeof data?.injectionSampleText === "string" && data.injectionSampleText ? (
              <div>
                样本原文（纯文本展示）：
                <code data-testid="privacy-sample-code">{data.injectionSampleText}</code>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {actionError ? <div role="alert" style={{ fontSize: 15, color: "var(--sf-danger, #ba392e)" }}>{actionError}</div> : null}

      <SfDialog layoutKind="reader"
        open={previewOpen}
        title="初建成果预览"
        description="左侧勾选要收进海底书房的笔记，右侧勾选要生效的记忆；未勾选的不会入库。"
        width="min(980px, 94vw)"
        onClose={() => setPreviewOpen(false)}
        footer={
          <>
            <button
              type="button"
              className="sf-btn"
              onClick={(e) => stopAndRun(e, () => setPreviewOpen(false))}
            >
              再看看
            </button>
            <button
              type="button"
              className="sf-btn sf-btn-primary"
              data-testid="confirm-ingest-btn"
              disabled={busyAction === "confirm"}
              onClick={(e) => stopAndRun(e, () => void handleConfirmIngest())}
            >
              确认收进海底书房
            </button>
          </>
        }
      >
        <style>{ONBOARDING_CSS}</style>
        <div data-testid="ingest-preview-body" style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          <div className="sf-preview-cols">
            <div className="sf-preview-col" data-testid="notes-preview-list">
              <h3 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>AI 起草笔记（{notesPreview.length}）</h3>
              {notesPreview.map((n) => (
                <div key={n.id} className="sf-preview-item" data-testid={`note-item-${n.id}`}>
                  <label style={{ display: "flex", alignItems: "flex-start", gap: 8, cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      data-testid={`note-checkbox-${n.id}`}
                      checked={isNoteSelected(n)}
                      style={{ width: 16, height: 16, marginTop: 3, accentColor: "var(--sf-btn-primary-bg, #075c63)" }}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => {
                        e.stopPropagation();
                        setNoteOverrides((prev) => ({ ...prev, [n.id]: e.target.checked }));
                      }}
                    />
                    <strong>{n.title}</strong>
                  </label>
                  <span className="sf-muted">来源文件：{n.sourceFile}</span>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                    {(n.tags ?? []).map((tag) => (
                      <span key={tag} className="sf-badge">{tag}</span>
                    ))}
                    {n.folder ? <span className="sf-badge">目录建议：{n.folder}</span> : null}
                  </div>
                  <div>
                    <button
                      type="button"
                      className="sf-btn sf-btn-ghost sf-btn-sm"
                      data-testid={`note-excerpt-toggle-${n.id}`}
                      aria-expanded={expandedNoteId === n.id}
                      onClick={(e) => stopAndRun(e, () => setExpandedNoteId((prev) => (prev === n.id ? null : n.id)))}
                    >
                      核对原文
                    </button>
                  </div>
                  {expandedNoteId === n.id ? (
                    <blockquote
                      data-testid={`note-excerpt-${n.id}`}
                      style={{ margin: 0, padding: "8px 12px", background: "var(--sf-surface-subtle, #f4f8fa)", borderLeft: "3px solid var(--sf-border-strong, #b8c8cf)", borderRadius: 8, fontSize: 15, whiteSpace: "pre-wrap" }}
                    >
                      {n.sourceExcerpt || "（未返回原文摘录）"}
                    </blockquote>
                  ) : null}
                </div>
              ))}
            </div>

            <div className="sf-preview-col" data-testid="memory-preview-list">
              <h3 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>建议记忆（{memoryPreview.length}）</h3>
              {memoryPreview.map((m) => (
                <div key={m.id} className="sf-preview-item" data-testid={`memory-item-${m.id}`}>
                  <label style={{ display: "flex", alignItems: "flex-start", gap: 8, cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      data-testid={`memory-checkbox-${m.id}`}
                      checked={isMemorySelected(m)}
                      style={{ width: 16, height: 16, marginTop: 3, accentColor: "var(--sf-btn-primary-bg, #075c63)" }}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => {
                        e.stopPropagation();
                        setMemoryOverrides((prev) => ({ ...prev, [m.id]: e.target.checked }));
                      }}
                    />
                    <span>{m.text}</span>
                  </label>
                  <div>
                    <span className="sf-badge sf-badge-accent">{m.scopeLabel}</span>
                  </div>
                </div>
              ))}
            </div>
          </div>

        </div>
      </SfDialog>
    </div>
  );
}

export interface DirectoryIngestModalProps {
  readonly open?: boolean;
  readonly onClose?: () => void;
  readonly apiBase?: string;
  readonly initialPollMs?: number;
  readonly onRunStarted?: (runId: string) => void;
  readonly onOpenLibrary?: (url?: string) => void;
}

let ingestReqSeq = 0;

export function DirectoryIngestModal(props: DirectoryIngestModalProps): ReactElement | null {
  const isOpen = props.open !== false;
  const [choice, setChoice] = useState<"synthetic" | "custom">("synthetic");
  const [customDir, setCustomDir] = useState("");
  const [starting, setStarting] = useState(false);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [previewInfo, setPreviewInfo] = useState<string>("");

  const startRun = async (): Promise<void> => {
    if (starting) return;
    const directoryName = choice === "synthetic" ? "装修资料" : customDir.trim();
    if (!directoryName) {
      setError("请先输入一个白名单目录路径，或选上方的合成演示目录。");
      return;
    }
    setStarting(true);
    setError("");
    try {
      ingestReqSeq += 1;
      const clientRequestId = `ing-req-${String(Date.now())}-${String(ingestReqSeq)}`;
      const res = await apiPost<{ runId?: string }>(props.apiBase, "/ingest/runs/start", {
        directoryName,
        clientRequestId,
        source: choice,
      });
      const runId = typeof res?.runId === "string" && res.runId ? res.runId : "";
      if (!runId) {
        setError("服务端没有返回 runId，请重试。");
        return;
      }
      setActiveRunId(runId);
      props.onRunStarted?.(runId);
    } catch {
      setError("没能启动整理任务，请确认目录在白名单内且服务可用。");
    } finally {
      setStarting(false);
    }
  };

  const previewDirectory = async (): Promise<void> => {
    const directoryName = choice === "synthetic" ? "装修资料" : customDir.trim();
    try {
      const res = await apiPost<Record<string, unknown>>(props.apiBase, "/ingest/preview-directory", {
        source: choice,
        directoryName,
      });
      const r = asRecord(res);
      if (r) {
        setPreviewInfo(`共 ${String(num(r["totalFiles"], 0))} 个文件，跳过 ${String(num(r["skippedCount"], 0))} 个，待整理 ${String(num(r["pendingFiles"], 0))} 个`);
      }
    } catch {
      setPreviewInfo("预览暂时不可用，可直接点开始整理查看实时进度。");
    }
  };

  return (
    <SfDialog layoutKind="review"
      open={isOpen}
      title="目录初建 · 整理资料进海底书房"
      description="选一个目录，系统只读其中的文本资料，自动脱敏后整理成知识草稿和候选记忆。"
      width={840}
      onClose={() => {
        if (props.onClose) props.onClose();
      }}
      footer={!activeRunId ? (
        <>
          <button
            type="button"
            className="sf-btn"
            onClick={(e) => stopAndRun(e, () => void previewDirectory())}
          >
            先预览目录
          </button>
          <button
            type="button"
            className="sf-btn sf-btn-primary"
            data-testid="start-ingest-btn"
            disabled={starting}
            onClick={(e) => stopAndRun(e, () => void startRun())}
          >
            {starting ? "正在启动…" : "开始整理"}
          </button>
        </>
      ) : (
        <>
          <button
            type="button"
            className="sf-btn sf-btn-ghost"
            onClick={(e) => {
              e.stopPropagation();
              setActiveRunId(null);
            }}
          >
            再整理另一个目录
          </button>
          {props.onClose ? (
            <button
              type="button"
              className="sf-btn"
              onClick={(e) => stopAndRun(e, () => props.onClose?.())}
            >
              收起窗口
            </button>
          ) : null}
        </>
      )}
    >
      <style>{ONBOARDING_CSS}</style>
      <div data-testid="directory-ingest-modal" style={{ display: "flex", flexDirection: "column", gap: 16 }} onClick={(e) => e.stopPropagation()}>
        {!activeRunId ? (
          <>
            <div className="sf-draft-section">
              <label className="sf-draft-row" style={{ cursor: "pointer" }}>
                <input
                  type="radio"
                  name="sf-ingest-dir-choice"
                  checked={choice === "synthetic"}
                  style={{ width: 16, height: 16, accentColor: "var(--sf-btn-primary-bg, #075c63)" }}
                  data-testid="dir-choice-synthetic"
                  onChange={() => setChoice("synthetic")}
                />
                <span>装修资料（合成示例）</span>
              </label>
              <div className="sf-muted">内含说明文档、表格与故意混入的大视频、黑名单文件、密码串与提示注入样本，方便现场看安全对抗。</div>
            </div>

            <div className="sf-draft-section">
              <label className="sf-draft-row" style={{ cursor: "pointer" }}>
                <input
                  type="radio"
                  name="sf-ingest-dir-choice"
                  checked={choice === "custom"}
                  style={{ width: 16, height: 16, accentColor: "var(--sf-btn-primary-bg, #075c63)" }}
                  data-testid="dir-choice-custom"
                  onChange={() => setChoice("custom")}
                />
                <span>白名单目录（自定义路径）</span>
              </label>
              <input
                type="text"
                className="sf-input"
                aria-label="白名单目录输入"
                placeholder="输入你授权的目录路径或目录名"
                data-testid="custom-directory-input"
                value={customDir}
                onClick={(e) => e.stopPropagation()}
                onChange={(e) => {
                  setCustomDir(e.target.value);
                  if (choice !== "custom") setChoice("custom");
                }}
                style={{ outline: "none" }}
              />
            </div>

            {previewInfo ? <p className="sf-muted" style={{ margin: 0 }}>{previewInfo}</p> : null}
            {error ? <p role="alert" style={{ margin: 0, color: "var(--sf-danger, #ba392e)", fontSize: 15 }}>{error}</p> : null}
          </>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <IngestProgressCard
              runId={activeRunId}
              apiBase={props.apiBase}
              initialPollMs={props.initialPollMs}
              onOpenLibrary={props.onOpenLibrary}
            />
          </div>
        )}
      </div>
    </SfDialog>
  );
}
