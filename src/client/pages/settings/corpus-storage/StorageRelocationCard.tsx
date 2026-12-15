import { BusyLabel } from "../../../components/BusyLabel.tsx";
/**
 * Storage Card 1: Managed Storage Locations, 6-Phase Relocation & Disk Self-Healing
 * (`src/client/pages/settings/corpus-storage/StorageRelocationCard.tsx`).
 */
import { useState, type ReactNode } from "react";
import {
  superfishApi,
  type CorpusStorageOverviewDto,
  type ManagedStorageKindDto,
  type RelocationJobDto,
  type RelocationPreflightResultDto,
  type StorageLocationsOverviewDto,
  type StorageReconcileOverviewDto,
} from "../../../api.ts";
import { Badge, LinearProgressBar } from "../../../components/Primitives.tsx";
import { SfSelect, type SfSelectOption } from "../../../components/SfSelect.tsx";
import { MissingVaultDocsPanel } from "../../../components/managed-storage/MissingVaultDocsPanel.tsx";
import { labelDiskReconcileIssue, labelRelocationPhase } from "../../../i18n-labels.ts";
import { formatBytes, formatIso } from "../../../utils/format.ts";

const STORAGE_KIND_OPTIONS: readonly SfSelectOption<ManagedStorageKindDto>[] = [
  { value: "corpus", label: "迁移全域语料库", hint: "包含 L1 热库、L2 只读冷分卷与语料大对象" },
  { value: "vault", label: "迁移个人知识库", hint: "包含本地 Markdown 文档目录与版本锚点" },
];

export interface StorageRelocationCardProps {
  readonly storageInfo: StorageLocationsOverviewDto | null;
  readonly corpusInfo: CorpusStorageOverviewDto | null;
  readonly reconcileInfo: StorageReconcileOverviewDto | null;
  readonly activeRelocationJob: RelocationJobDto | null;
  readonly storageLoading: boolean;
  readonly onActiveRelocationJobChange: (job: RelocationJobDto | null) => void;
  readonly onReconcileInfoChange: (info: StorageReconcileOverviewDto | null) => void;
  readonly onRefreshStorage: () => Promise<void>;
  readonly onOverviewChanged?: () => void;
  readonly onError: (err: { readonly code: string; readonly message: string } | null) => void;
  readonly onNotice: (msg: string | null) => void;
}

export function StorageRelocationCard(props: StorageRelocationCardProps): ReactNode {
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [relocateKind, setRelocateKind] = useState<ManagedStorageKindDto>("corpus");
  const [relocateTarget, setRelocateTarget] = useState("");
  const [relocateCleanup, setRelocateCleanup] = useState(false);
  const [preflightResult, setPreflightResult] = useState<RelocationPreflightResultDto | null>(null);

  const [rebindFingerprint, setRebindFingerprint] = useState("");
  const [rebindNewPath, setRebindNewPath] = useState("");
  /** Always-available entry point: 「重绑目录」 must never hide behind a reconcile run. */
  const [showRebindForm, setShowRebindForm] = useState(false);

  const { activeRelocationJob, reconcileInfo, storageInfo, corpusInfo } = props;

  /**
   * A missing vault root is ONLY ever signalled by a real `vault_root_missing`
   * issue. `report.vaultRootPresent === false` on a freshly initialised profile
   * means "not created yet", which is not an error and must never raise the red
   * 「整目录缺失」 banner (that false alarm is what fix A removes).
   */
  const rootMissingIssue =
    reconcileInfo?.report.issues.find((i) => i.code === "vault_root_missing") ?? null;

  const runPreflightRelocation = async (): Promise<void> => {
    if (!relocateTarget.trim()) {
      props.onError({ code: "INVALID_PATH", message: "请先输入目标目录的绝对路径。" });
      return;
    }
    setBusyKey("reloc:preflight");
    props.onError(null);
    props.onNotice(null);
    const res = await superfishApi.preflightStorageRelocation({
      kind: relocateKind,
      targetPath: relocateTarget.trim(),
    });
    setBusyKey(null);
    if (!res.ok) {
      setPreflightResult(null);
      props.onError({ code: res.code, message: `迁移预检失败：${res.message}` });
      return;
    }
    setPreflightResult(res.data);
    if (res.data.ok) {
      props.onNotice(
        `预检通过：共 ${res.data.totalFiles} 个文件（${formatBytes(res.data.totalBytes)}），目标磁盘剩余 ${formatBytes(res.data.availableBytes)}，可安全启动整体迁移。`,
      );
    } else {
      props.onError({
        code: "PREFLIGHT_ISSUES",
        message: `预检未通过：${res.data.issues.join("；") || "请检查目标路径与磁盘空间"}`,
      });
    }
  };

  const startRelocation = async (): Promise<void> => {
    if (!relocateTarget.trim()) return;
    setBusyKey("reloc:start");
    props.onError(null);
    props.onNotice(null);
    const res = await superfishApi.startStorageRelocation({
      kind: relocateKind,
      targetPath: relocateTarget.trim(),
      cleanupSource: relocateCleanup,
      actor: "owner",
    });
    setBusyKey(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: `启动迁移失败：${res.message}` });
      return;
    }
    setPreflightResult(null);
    props.onActiveRelocationJobChange(res.data.job);
    props.onNotice(
      `已启动${relocateKind === "corpus" ? "全域语料库" : "个人知识库"}整体迁移任务，下方进度条将每秒实时刷新。`,
    );
  };

  const runDiskReconcile = async (showNotice = true): Promise<void> => {
    setBusyKey("storage:reconcile");
    props.onError(null);
    // Force a fresh on-disk scan: the host may otherwise answer from a cached report.
    const res = await superfishApi.reconcileStorage(true);
    setBusyKey(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: `盘面对账失败：${res.message}` });
      return;
    }
    props.onReconcileInfoChange(res.data);
    const missingRoot = res.data.report.issues.find((i) => i.code === "vault_root_missing");
    if (missingRoot) {
      // Detected a real missing root → surface the form and prefill its fingerprint.
      setShowRebindForm(true);
      if (!rebindFingerprint) setRebindFingerprint(missingRoot.targetId);
    }
    if (showNotice) {
      const issueCount = res.data.report.issues.length;
      props.onNotice(
        issueCount === 0
          ? "盘面对账完成：托管语料库、冷分卷与知识库目录均与磁盘完全一致。"
          : `盘面对账完成：共检出 ${issueCount} 项盘面差异（缺失知识库文档 ${res.data.missingVaultDocs.length} 篇、缺失冷分卷 ${res.data.report.corpusMissingVolumesCount} 个）。`,
      );
    }
  };

  const handleRebindVaultRoot = async (): Promise<void> => {
    if (!rebindFingerprint.trim() || !rebindNewPath.trim()) {
      props.onError({ code: "INVALID_PARAMS", message: "请填写待重绑的知识库根指纹与新目录绝对路径。" });
      return;
    }
    setBusyKey("vault:rebind");
    props.onError(null);
    const res = await superfishApi.rebindMissingVaultRoot({
      rootFingerprint: rebindFingerprint.trim(),
      newRootPath: rebindNewPath.trim(),
      actor: "owner",
    });
    setBusyKey(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: `重绑知识库目录失败：${res.message}` });
      return;
    }
    setRebindNewPath("");
    props.onNotice(`已将知识库根目录重新绑定至 ${res.data.newRootPath}，并完成盘面复检。`);
    await Promise.all([props.onRefreshStorage(), runDiskReconcile(false)]);
    props.onOverviewChanged?.();
  };

  return (
    <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <div>
          <strong style={{ fontSize: 15 }}>托管存储位置与整体迁移（语料库 + 知识库）</strong>
          <div style={{ fontSize: 13, color: "var(--sf-ink-3)", marginTop: 2 }}>
            采用「预检 → 静默刷盘 → 流式复制 → SHA-256 逐字节校验 → 原子切换」六阶段闭环，失败自动回滚不丢数据。
          </div>
        </div>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          <button
            type="button"
            className="sf-btn"
            disabled={props.storageLoading}
            onClick={() => void props.onRefreshStorage()}
          >
            <BusyLabel busy={props.storageLoading} pending="刷新中…">刷新状态</BusyLabel>
          </button>
          <button
            type="button"
            className="sf-btn sf-btn-primary"
            disabled={busyKey === "storage:reconcile"}
            onClick={() => void runDiskReconcile(true)}
          >
            <BusyLabel busy={busyKey === "storage:reconcile"} pending="对账扫描中…">立即盘面对账（删文件/删分卷自愈）</BusyLabel>
          </button>
        </div>
      </div>

      {/* Current Managed Paths */}
      <div className="sf-grid-2">
        <div style={{ padding: "10px 12px", borderRadius: 8, background: "var(--sf-surface-subtle)", border: "1px solid var(--sf-border)", display: "flex", flexDirection: "column", gap: 4 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
            <strong style={{ fontSize: 13 }}>全域语料托管目录</strong>
            <Badge tone="accent">L1 热库 + L2 冷分卷</Badge>
          </div>
          <div className="sf-mono" style={{ fontSize: 13, color: "var(--sf-ink-2)", wordBreak: "break-all" }}>
            {storageInfo?.locations.corpusRoot ?? corpusInfo?.corpusRoot ?? "读取中…"}
          </div>
        </div>
        <div style={{ padding: "10px 12px", borderRadius: 8, background: "var(--sf-surface-subtle)", border: "1px solid var(--sf-border)", display: "flex", flexDirection: "column", gap: 4 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
            <strong style={{ fontSize: 13 }}>个人知识库托管目录</strong>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <Badge tone="ok">标准 Markdown</Badge>
              <button
                type="button"
                className="sf-btn"
                style={{ padding: "2px 8px", fontSize: 13 }}
                onClick={() => setShowRebindForm((v) => !v)}
                title="目录被移动或删除后，可在此重新绑定到新位置"
              >
                {showRebindForm ? "收起重绑" : "重绑目录"}
              </button>
            </div>
          </div>
          <div className="sf-mono" style={{ fontSize: 13, color: "var(--sf-ink-2)", wordBreak: "break-all" }}>
            {storageInfo?.locations.vaultRoot ?? "读取中…"}
          </div>
        </div>
      </div>

      {/* Relocation Controls */}
      <div style={{ borderTop: "1px solid var(--sf-border)", paddingTop: 10, display: "flex", flexDirection: "column", gap: 8 }}>
        <strong style={{ fontSize: 13 }}>整体迁移到新目录</strong>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <SfSelect
            ariaLabel="选择迁移对象"
            value={relocateKind}
            options={STORAGE_KIND_OPTIONS}
            onChange={(val) => {
              setRelocateKind(val);
              setPreflightResult(null);
            }}
            style={{ minWidth: 175 }}
          />
          <input
            className="sf-input sf-mono"
            style={{ flex: 1, minWidth: 220 }}
            value={relocateTarget}
            onChange={(e) => {
              setRelocateTarget(e.target.value);
              setPreflightResult(null);
            }}
            placeholder="输入目标目录绝对路径（例如 /data/superfish-storage）"
          />
          <button
            type="button"
            className="sf-btn"
            disabled={busyKey === "reloc:preflight" || !relocateTarget.trim() || activeRelocationJob?.status === "running"}
            onClick={() => void runPreflightRelocation()}
          >
            <BusyLabel busy={busyKey === "reloc:preflight"} pending="预检中…">先做预检</BusyLabel>
          </button>
          <button
            type="button"
            className="sf-btn sf-btn-primary"
            disabled={busyKey === "reloc:start" || !relocateTarget.trim() || activeRelocationJob?.status === "running"}
            onClick={() => void startRelocation()}
          >
            <BusyLabel busy={busyKey === "reloc:start"} pending="启动中…">开始整体迁移</BusyLabel>
          </button>
        </div>

        <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13, color: "var(--sf-ink-2)", cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={relocateCleanup}
            onChange={(e) => setRelocateCleanup(e.target.checked)}
          />
          校验通过后自动清理源目录（默认不勾选，保留旧目录副本更安全）
        </label>

        {preflightResult && (
          <div
            style={{
              padding: "9px 12px",
              borderRadius: 8,
              background: preflightResult.ok ? "var(--sf-ok-soft)" : "var(--sf-danger-soft)",
              border: `1px solid ${preflightResult.ok ? "var(--sf-ok-border)" : "var(--sf-danger-border)"}`,
              fontSize: 13,
              display: "flex",
              flexDirection: "column",
              gap: 4,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <Badge tone={preflightResult.ok ? "ok" : "danger"}>
                {preflightResult.ok ? "预检通过" : "预检存在阻断项"}
              </Badge>
              <span className="sf-num">
                文件数：{preflightResult.totalFiles} · 总大小：{formatBytes(preflightResult.totalBytes)} · 需预留空间：{formatBytes(preflightResult.requiredBytes)} · 目标盘余量：{formatBytes(preflightResult.availableBytes)}
              </span>
            </div>
            {preflightResult.targetNonEmpty && (
              <div style={{ fontSize: 13, color: "var(--sf-warn)" }}>
                提示：目标目录非空，迁移会仅覆盖同名目标文件并保留其他文件。
              </div>
            )}
            {preflightResult.issues.length > 0 && (
              <div style={{ fontSize: 13, color: "var(--sf-danger)" }}>
                阻断原因：{preflightResult.issues.join("；")}
              </div>
            )}
          </div>
        )}

        {activeRelocationJob && (
          <div
            style={{
              padding: "10px 12px",
              borderRadius: 9,
              background: activeRelocationJob.status === "running" ? "var(--sf-accent-soft)" : "var(--sf-surface-subtle)",
              border: `1px solid ${activeRelocationJob.status === "running" ? "var(--sf-accent-border)" : activeRelocationJob.status === "failed" ? "var(--sf-danger-border)" : "var(--sf-border)"}`,
              display: "flex",
              flexDirection: "column",
              gap: 7,
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <strong style={{ fontSize: 13 }}>
                  {activeRelocationJob.kind === "corpus" ? "全域语料库迁移" : "个人知识库迁移"}
                </strong>
                <Badge tone={labelRelocationPhase(activeRelocationJob.phase).tone}>
                  {labelRelocationPhase(activeRelocationJob.phase).label}
                </Badge>
                <span className="sf-num" style={{ fontSize: 13, fontWeight: 600 }}>
                  {Math.min(100, Math.max(0, Math.round(activeRelocationJob.percent)))}%
                </span>
              </div>
              {activeRelocationJob.status === "running" && (
                <Badge tone="accent">实时刷新中 · 1s</Badge>
              )}
            </div>

            <LinearProgressBar
              percent={activeRelocationJob.percent}
              height={7}
              tone={
                activeRelocationJob.status === "done"
                  ? "ok"
                  : activeRelocationJob.status === "failed"
                    ? "danger"
                    : "accent"
              }
            />

            <div className="sf-num" style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap", fontSize: 13, color: "var(--sf-ink-2)" }}>
              <span>
                已迁移文件：{activeRelocationJob.copiedFiles} / {activeRelocationJob.totalFiles}（已校验 {activeRelocationJob.verifiedFiles}）
              </span>
              <span>
                已迁移字节：{formatBytes(activeRelocationJob.copiedBytes)} / {formatBytes(activeRelocationJob.totalBytes)}
              </span>
            </div>

            {activeRelocationJob.currentFile && (
              <div className="sf-mono" style={{ fontSize: 13, color: "var(--sf-ink-3)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                当前处理文件：{activeRelocationJob.currentFile}
              </div>
            )}

            {activeRelocationJob.errorMessage && (
              <div role="alert" style={{ fontSize: 13, color: "var(--sf-danger)" }}>
                迁移异常：{activeRelocationJob.errorMessage}
              </div>
            )}
          </div>
        )}

        {(storageInfo?.history.length ?? 0) > 0 && (
          <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
            <span style={{ fontSize: 13, fontWeight: 600, color: "var(--sf-ink-2)" }}>
              历史迁移记录 ({storageInfo!.history.length})
            </span>
            <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 5, maxHeight: 140 }}>
              {storageInfo!.history.slice(0, 8).map((job) => {
                const ph = labelRelocationPhase(job.phase);
                return (
                  <div
                    key={job.jobId}
                    style={{
                      padding: "6px 10px",
                      borderRadius: 7,
                      background: "var(--sf-surface-subtle)",
                      border: "1px solid var(--sf-border)",
                      fontSize: 13,
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: 8,
                      flexWrap: "wrap",
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", minWidth: 0, flex: 1 }}>
                      <Badge tone={ph.tone}>{ph.label}</Badge>
                      <strong>{job.kind === "corpus" ? "语料库" : "知识库"}</strong>
                      <span className="sf-mono" style={{ fontSize: 13, color: "var(--sf-ink-3)", overflow: "hidden", textOverflow: "ellipsis" }}>
                        → {job.targetPath}
                      </span>
                    </div>
                    <span className="sf-num" style={{ fontSize: 13, color: "var(--sf-ink-3)", whiteSpace: "nowrap" }}>
                      {job.totalFiles} 文件 · {formatBytes(job.totalBytes)} · {formatIso(job.startedAt, "minute")}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Disk Reconciliation & 5-Scenario Self-Healing Results */}
      {reconcileInfo && (
        <div style={{ borderTop: "1px solid var(--sf-border)", paddingTop: 10, display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <strong style={{ fontSize: 13 }}>
              盘面对账与 5 类自愈扫描结果（{formatIso(reconcileInfo.report.checkedAt, "datetime")}）
            </strong>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              <Badge tone={reconcileInfo.report.corpusHotPresent ? "ok" : "danger"}>
                L1 热库：{reconcileInfo.report.corpusHotPresent ? "在位" : "缺失"}
              </Badge>
              <Badge tone={rootMissingIssue ? "danger" : "ok"}>
                知识库目录：{rootMissingIssue ? "缺失" : "在位"}
              </Badge>
              <Badge tone={reconcileInfo.report.vaultMissingDocsCount > 0 ? "warn" : "ok"}>
                缺失文档：{reconcileInfo.report.vaultMissingDocsCount}
              </Badge>
              <Badge tone={reconcileInfo.report.corpusMissingVolumesCount > 0 ? "warn" : "ok"}>
                缺失冷分卷：{reconcileInfo.report.corpusMissingVolumesCount}
              </Badge>
              <Badge tone="neutral">
                外部源已清理：{reconcileInfo.report.corpusDeletedSourcesCount}
              </Badge>
            </div>
          </div>

          {reconcileInfo.report.issues.length === 0 ? (
            <div style={{ fontSize: 13, color: "var(--sf-ok)" }}>
              全部 5 类自愈探针检查通过，未发现磁盘缺失或损坏。
            </div>
          ) : (
            <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 220 }}>
              {reconcileInfo.report.issues.map((iss) => {
                const meta = labelDiskReconcileIssue(iss.code);
                return (
                  <div
                    key={iss.issueId}
                    style={{
                      padding: "8px 10px",
                      borderRadius: 8,
                      background: "var(--sf-surface-subtle)",
                      border: "1px solid var(--sf-border)",
                      display: "flex",
                      flexDirection: "column",
                      gap: 3,
                      fontSize: 13,
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <Badge tone={meta.tone}>{meta.title}</Badge>
                      <span style={{ color: "var(--sf-ink-2)" }}>{iss.detail || meta.hint}</span>
                    </div>
                    <div className="sf-mono" style={{ fontSize: 13, color: "var(--sf-ink-3)", wordBreak: "break-all" }}>
                      路径：{iss.absPath || iss.relPath}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          <MissingVaultDocsPanel
            missingDocs={reconcileInfo.missingVaultDocs}
            heading={`待处置缺失知识库文档（${reconcileInfo.missingVaultDocs.length} 篇）`}
            cardTone="warn"
            onError={props.onError}
            onNotice={props.onNotice}
            onChanged={async () => {
              await runDiskReconcile(false);
              props.onOverviewChanged?.();
            }}
          />

        </div>
      )}

      {/* Rebind entry: ALWAYS reachable from the vault-directory card above,
          never gated behind 「立即盘面对账」 having been clicked first. */}
      {(showRebindForm || rootMissingIssue !== null) && (
        <div style={{ borderTop: "1px solid var(--sf-border)", paddingTop: 10, display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <strong style={{ fontSize: 13 }}>重绑个人知识库目录</strong>
            <button
              type="button"
              className="sf-btn"
              style={{ padding: "2px 8px", fontSize: 13 }}
              onClick={() => setShowRebindForm(false)}
            >
              收起
            </button>
          </div>

          {rootMissingIssue ? (
            <div
              role="alert"
              style={{
                padding: "9px 12px",
                borderRadius: 8,
                background: "var(--sf-danger-soft)",
                border: "1px solid var(--sf-danger-border)",
                fontSize: 13,
                color: "var(--sf-danger)",
                display: "flex",
                flexDirection: "column",
                gap: 3,
              }}
            >
              <span>知识库整目录缺失，已自动回填根指纹；把新目录路径填入下方即可完成重绑。</span>
              <span className="sf-mono" style={{ fontSize: 13, wordBreak: "break-all" }}>
                缺失目录：{rootMissingIssue.absPath || rootMissingIssue.relPath}
              </span>
            </div>
          ) : (
            <div style={{ fontSize: 13, color: "var(--sf-ink-2)" }}>
              目录被移动、迁移或重建后，把知识库根重新绑定到已存在的新目录即可；库内历史快照与版本锚点不会丢失。根指纹可在下方填写，或先点「立即盘面对账」自动回填。
            </div>
          )}

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <input
              className="sf-input sf-mono"
              style={{ width: 210 }}
              value={rebindFingerprint}
              onChange={(e) => setRebindFingerprint(e.target.value)}
              placeholder="知识库根指纹 (rootFingerprint)"
            />
            <input
              className="sf-input sf-mono"
              style={{ flex: 1, minWidth: 220 }}
              value={rebindNewPath}
              onChange={(e) => setRebindNewPath(e.target.value)}
              placeholder="输入已存在的新知识库目录绝对路径"
            />
            <button
              type="button"
              className="sf-btn sf-btn-primary"
              disabled={busyKey === "vault:rebind" || !rebindFingerprint.trim() || !rebindNewPath.trim()}
              onClick={() => void handleRebindVaultRoot()}
            >
              <BusyLabel busy={busyKey === "vault:rebind"} pending="重绑中…">重绑新目录</BusyLabel>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
