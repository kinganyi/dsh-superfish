import { BusyLabel } from "../../../components/BusyLabel.tsx";
import { SfLoading } from "../../../components/SfLoading.tsx";
/**
 * 存储 · 存储位置、整体迁移与目录检查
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
import { SfButton } from "../../../components/ui/SfButton.tsx";
import { SfInput } from "../../../components/ui/SfInput.tsx";

const STORAGE_KIND_OPTIONS: readonly SfSelectOption<ManagedStorageKindDto>[] = [
  { value: "corpus", label: "迁移语料库", hint: "包含活跃库、历史归档分卷与附件" },
  { value: "vault", label: "迁移个人知识库", hint: "包含知识库文档目录与历史版本" },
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
        `预检通过：${res.data.totalFiles} 个文件，目标磁盘可用 ${formatBytes(res.data.availableBytes)}。`,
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
      `已开始${relocateKind === "corpus" ? "语料库" : "个人知识库"}迁移，可在下方查看进度。`,
    );
  };

  const runDiskReconcile = async (showNotice = true): Promise<void> => {
    setBusyKey("storage:reconcile");
    props.onError(null);
    // Force a fresh on-disk scan: the host may otherwise answer from a cached report.
    const res = await superfishApi.reconcileStorage(true);
    setBusyKey(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: `目录检查失败：${res.message}` });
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
          ? "检查通过，未发现文件缺失或损坏。"
          : `发现 ${issueCount} 项差异，请查看检查结果。`,
      );
    }
  };

  const handleRebindVaultRoot = async (): Promise<void> => {
    if (!rebindFingerprint.trim() || !rebindNewPath.trim()) {
      props.onError({ code: "INVALID_PARAMS", message: "请填写目录标识和新目录路径。" });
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
      props.onError({ code: res.code, message: `重新绑定知识库目录失败：${res.message}` });
      return;
    }
    setRebindNewPath("");
    props.onNotice("知识库目录已重新绑定。");
    await Promise.all([props.onRefreshStorage(), runDiskReconcile(false)]);
    props.onOverviewChanged?.();
  };

  return (
    <div className="sf-card" data-setting-anchor="storage-relocate" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        <div>
          <strong style={{ fontSize: "var(--sf-font-body, 15px)" }}>存储位置与整体迁移</strong>
          <div style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)", marginTop: 4 }}>
            迁移会自动校验文件完整性，失败时原目录保持不变。
          </div>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <SfButton
            type="button"

            disabled={props.storageLoading}
            onClick={() => void props.onRefreshStorage()}
          >
            <BusyLabel busy={props.storageLoading} pending="刷新中…">刷新状态</BusyLabel>
          </SfButton>
          <SfButton variant="primary"
            type="button"

            disabled={busyKey === "storage:reconcile"}
            onClick={() => void runDiskReconcile(true)}
          >
            <BusyLabel busy={busyKey === "storage:reconcile"} pending="检查中…">检查目录一致性</BusyLabel>
          </SfButton>
        </div>
      </div>

      {/* Current Managed Paths */}
      <div className="sf-grid-2">
        <div style={{ padding: 12, borderRadius: 8, background: "var(--sf-surface-subtle)", border: "1px solid var(--sf-border)", display: "flex", flexDirection: "column", gap: 4 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
            <strong style={{ fontSize: "var(--sf-font-body, 15px)" }}>语料库目录</strong>
          </div>
          <div className="sf-mono" style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)", wordBreak: "break-all" }}>
            {storageInfo?.locations.corpusRoot ?? corpusInfo?.corpusRoot ?? <SfLoading variant="compact" label="读取中…" />}
          </div>
        </div>
        <div style={{ padding: 12, borderRadius: 8, background: "var(--sf-surface-subtle)", border: "1px solid var(--sf-border)", display: "flex", flexDirection: "column", gap: 4 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
            <strong style={{ fontSize: "var(--sf-font-body, 15px)" }}>知识库目录</strong>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <SfButton size="sm"
                type="button"

                onClick={() => setShowRebindForm((v) => !v)}
                title="目录移动或丢失后可重新绑定"
              >
                {showRebindForm ? "收起重绑" : "重绑目录"}
              </SfButton>
            </div>
          </div>
          <div className="sf-mono" style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)", wordBreak: "break-all" }}>
            {storageInfo?.locations.vaultRoot ?? <SfLoading variant="compact" label="读取中…" />}
          </div>
        </div>
      </div>

      {/* Relocation Controls */}
      <div style={{ borderTop: "1px solid var(--sf-border)", paddingTop: 12, display: "flex", flexDirection: "column", gap: 8 }}>
        <strong style={{ fontSize: "var(--sf-font-body, 15px)" }}>整体迁移到新目录</strong>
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
          <SfInput

            style={{ flex: 1, minWidth: 220 }}
            value={relocateTarget}
            onChange={(e) => {
              setRelocateTarget(e.target.value);
              setPreflightResult(null);
            }}
            placeholder="输入新目录的绝对路径"
          />
          <SfButton
            type="button"

            disabled={busyKey === "reloc:preflight" || !relocateTarget.trim() || activeRelocationJob?.status === "running"}
            onClick={() => void runPreflightRelocation()}
          >
            <BusyLabel busy={busyKey === "reloc:preflight"} pending="预检中…">先做预检</BusyLabel>
          </SfButton>
          <SfButton variant="primary"
            type="button"

            disabled={busyKey === "reloc:start" || !relocateTarget.trim() || activeRelocationJob?.status === "running"}
            onClick={() => void startRelocation()}
          >
            <BusyLabel busy={busyKey === "reloc:start"} pending="启动中…">开始整体迁移</BusyLabel>
          </SfButton>
        </div>

        <label style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)", cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={relocateCleanup}
            onChange={(e) => setRelocateCleanup(e.target.checked)}
          />
          校验通过后删除原目录
        </label>

        {preflightResult && (
          <div
            style={{
              padding: "9px 12px",
              borderRadius: 8,
              background: preflightResult.ok ? "var(--sf-ok-soft)" : "var(--sf-danger-soft)",
              border: `1px solid ${preflightResult.ok ? "var(--sf-ok-border)" : "var(--sf-danger-border)"}`,
              fontSize: "var(--sf-font-body, 15px)",
              display: "flex",
              flexDirection: "column",
              gap: 4,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <Badge tone={preflightResult.ok ? "ok" : "danger"}>
                {preflightResult.ok ? "预检通过" : "无法迁移"}
              </Badge>
              <span className="sf-num">
                文件 {preflightResult.totalFiles} 个 · 共 {formatBytes(preflightResult.totalBytes)} · 需要 {formatBytes(preflightResult.requiredBytes)} · 目标磁盘可用 {formatBytes(preflightResult.availableBytes)}
              </span>
            </div>
            {preflightResult.targetNonEmpty && (
              <div style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-warn)" }}>
                目标目录非空，同名文件会被覆盖，其他文件保留。
              </div>
            )}
            {preflightResult.issues.length > 0 && (
              <div style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-danger)" }}>
                未通过原因：{preflightResult.issues.join("；")}
              </div>
            )}
          </div>
        )}

        {activeRelocationJob && (
          <div
            style={{
              padding: 12,
              borderRadius: 8,
              background: activeRelocationJob.status === "running" ? "var(--sf-accent-soft)" : "var(--sf-surface-subtle)",
              border: `1px solid ${activeRelocationJob.status === "running" ? "var(--sf-accent-border)" : activeRelocationJob.status === "failed" ? "var(--sf-danger-border)" : "var(--sf-border)"}`,
              display: "flex",
              flexDirection: "column",
              gap: 7,
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <strong style={{ fontSize: "var(--sf-font-body, 15px)" }}>
                  {activeRelocationJob.kind === "corpus" ? "语料库迁移" : "个人知识库迁移"}
                </strong>
                <Badge tone={labelRelocationPhase(activeRelocationJob.phase).tone}>
                  {labelRelocationPhase(activeRelocationJob.phase).label}
                </Badge>
                <span className="sf-num" style={{ fontSize: "var(--sf-font-body, 15px)", fontWeight: 600 }}>
                  {Math.min(100, Math.max(0, Math.round(activeRelocationJob.percent)))}%
                </span>
              </div>
              {activeRelocationJob.status === "running" && (
                <Badge tone="accent">自动更新</Badge>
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

            <div className="sf-num" style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap", fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)" }}>
              <span>
                已迁移 {activeRelocationJob.copiedFiles} / {activeRelocationJob.totalFiles} 个文件 · 已校验 {activeRelocationJob.verifiedFiles} 个
              </span>
              <span>
                已迁移大小：{formatBytes(activeRelocationJob.copiedBytes)} / {formatBytes(activeRelocationJob.totalBytes)}
              </span>
            </div>

            {activeRelocationJob.currentFile && (
              <div className="sf-mono" style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                正在迁移：{activeRelocationJob.currentFile}
              </div>
            )}

            {activeRelocationJob.errorMessage && (
              <div role="alert" style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-danger)" }}>
                迁移失败：{activeRelocationJob.errorMessage}
              </div>
            )}
          </div>
        )}

        {(storageInfo?.history.length ?? 0) > 0 && (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <span style={{ fontSize: "var(--sf-font-body, 15px)", fontWeight: 600, color: "var(--sf-ink-2)" }}>
              迁移记录（{storageInfo!.history.length}）
            </span>
            <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: 140 }}>
              {storageInfo!.history.slice(0, 8).map((job) => {
                const ph = labelRelocationPhase(job.phase);
                return (
                  <div
                    key={job.jobId}
                    style={{
                      padding: "6px 10px",
                      borderRadius: 8,
                      background: "var(--sf-surface-subtle)",
                      border: "1px solid var(--sf-border)",
                      fontSize: "var(--sf-font-body, 15px)",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: 8,
                      flexWrap: "wrap",
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", minWidth: 0, flex: 1 }}>
                      <Badge tone={ph.tone}>{ph.label}</Badge>
                      <strong>{job.kind === "corpus" ? "语料库" : "知识库"}</strong>
                      <span className="sf-mono" style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)", overflow: "hidden", textOverflow: "ellipsis" }}>
                        → {job.targetPath}
                      </span>
                    </div>
                    <span className="sf-num" style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)", whiteSpace: "nowrap" }}>
                      {job.totalFiles} 个文件 · {formatBytes(job.totalBytes)} · {formatIso(job.startedAt, "minute")}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* 目录检查结果 */}
      {reconcileInfo && (
        <div style={{ borderTop: "1px solid var(--sf-border)", paddingTop: 12, display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <strong style={{ fontSize: "var(--sf-font-body, 15px)" }}>
              目录检查结果（{formatIso(reconcileInfo.report.checkedAt, "datetime")}）
            </strong>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <Badge tone={reconcileInfo.report.corpusHotPresent ? "ok" : "danger"}>
                语料活跃库：{reconcileInfo.report.corpusHotPresent ? "正常" : "缺失"}
              </Badge>
              <Badge tone={rootMissingIssue ? "danger" : "ok"}>
                知识库目录：{rootMissingIssue ? "缺失" : "正常"}
              </Badge>
              <Badge tone={reconcileInfo.report.vaultMissingDocsCount > 0 ? "warn" : "ok"}>
                缺失文档：{reconcileInfo.report.vaultMissingDocsCount}
              </Badge>
              <Badge tone={reconcileInfo.report.corpusMissingVolumesCount > 0 ? "warn" : "ok"}>
                缺失归档分卷：{reconcileInfo.report.corpusMissingVolumesCount}
              </Badge>
              <Badge tone="neutral">
                已清理源目录：{reconcileInfo.report.corpusDeletedSourcesCount}
              </Badge>
            </div>
          </div>

          {reconcileInfo.report.issues.length === 0 ? (
            <div style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ok)" }}>
              检查通过，未发现文件缺失或损坏。
            </div>
          ) : (
            <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: 220 }}>
              {reconcileInfo.report.issues.map((iss) => {
                const meta = labelDiskReconcileIssue(iss.code);
                return (
                  <div
                    key={iss.issueId}
                    style={{
                      padding: "8px 12px",
                      borderRadius: 8,
                      background: "var(--sf-surface-subtle)",
                      border: "1px solid var(--sf-border)",
                      display: "flex",
                      flexDirection: "column",
                      gap: 3,
                      fontSize: "var(--sf-font-body, 15px)",
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <Badge tone={meta.tone}>{meta.title}</Badge>
                      <span style={{ color: "var(--sf-ink-2)" }}>{iss.detail || meta.hint}</span>
                    </div>
                    <div className="sf-mono" style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)", wordBreak: "break-all" }}>
                      路径：{iss.absPath || iss.relPath}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          <MissingVaultDocsPanel
            missingDocs={reconcileInfo.missingVaultDocs}
            heading={`缺失文档（${reconcileInfo.missingVaultDocs.length} 篇）`}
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

      {/* 重绑入口始终可从上方知识库目录卡片打开，不依赖先点击目录检查。 */}
      {(showRebindForm || rootMissingIssue !== null) && (
        <div style={{ borderTop: "1px solid var(--sf-border)", paddingTop: 12, display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <strong style={{ fontSize: "var(--sf-font-body, 15px)" }}>重新绑定知识库目录</strong>
            <SfButton size="sm"
              type="button"

              onClick={() => setShowRebindForm(false)}
            >
              收起
            </SfButton>
          </div>

          {rootMissingIssue ? (
            <div
              role="alert"
              style={{
                padding: "9px 12px",
                borderRadius: 8,
                background: "var(--sf-danger-soft)",
                border: "1px solid var(--sf-danger-border)",
                fontSize: "var(--sf-font-body, 15px)",
                color: "var(--sf-danger)",
                display: "flex",
                flexDirection: "column",
                gap: 3,
              }}
            >
              <span>知识库目录已丢失，请填写新目录路径完成重新绑定。</span>
              <span className="sf-mono" style={{ fontSize: "var(--sf-font-body, 15px)", wordBreak: "break-all" }}>
                缺失目录：{rootMissingIssue.absPath || rootMissingIssue.relPath}
              </span>
            </div>
          ) : (
            <div style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)" }}>
              <div>目录被移动后，可重新绑定到新目录，历史版本不会丢失。</div>
              <div>不知道目录标识时，点「检查目录一致性」可自动获取。</div>
            </div>
          )}

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <SfInput

              style={{ width: 210 }}
              value={rebindFingerprint}
              onChange={(e) => setRebindFingerprint(e.target.value)}
              placeholder="目录标识（先点检查可自动获取）"
            />
            <SfInput

              style={{ flex: 1, minWidth: 220 }}
              value={rebindNewPath}
              onChange={(e) => setRebindNewPath(e.target.value)}
              placeholder="新知识库目录的绝对路径"
            />
            <SfButton variant="primary"
              type="button"

              disabled={busyKey === "vault:rebind" || !rebindFingerprint.trim() || !rebindNewPath.trim()}
              onClick={() => void handleRebindVaultRoot()}
            >
              <BusyLabel busy={busyKey === "vault:rebind"} pending="绑定中…">重新绑定</BusyLabel>
            </SfButton>
          </div>
        </div>
      )}
    </div>
  );
}
