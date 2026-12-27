import { BusyLabel } from "../../components/BusyLabel.tsx";
/**
 * 设置 · 健康检查、数据完整性与在线备份
 * (`src/client/pages/settings/HealthBackupSection.tsx`).
 */
import { useState, type ReactNode } from "react";
import {
  superfishApi,
  type BackupManifestDto,
  type DoctorDto,
  type HealthDto,
} from "../../api.ts";
import { Badge, StatusDot } from "../../components/Primitives.tsx";
import { DB_LABEL_ZH, HOST_SERVICE_ZH } from "../../i18n-labels.ts";
import { formatBytes, formatIso } from "../../utils/format.ts";
import { formatBuildTimeUtc, gitDirtyLabel, shortGitCommit } from "../../utils/build-info.ts";
import { TrueBackupPanel } from "./w3-storage/TrueBackupPanel.tsx";

function parseDoctorDiagnostics(doctor: DoctorDto): {
  readonly ftsOk: boolean | null;
  readonly degradedCount: number | null;
  readonly reconcileOk: boolean | null;
  readonly freshnessText: string | null;
} {
  let ftsOk: boolean | null = null;
  let degradedCount: number | null = typeof doctor.corpusDegradedCount === "number" ? doctor.corpusDegradedCount : null;
  let reconcileOk: boolean | null = null;
  let freshnessText: string | null = null;

  for (const note of doctor.notes ?? []) {
    if (note.startsWith("corpusFtsIntegrity:")) {
      ftsOk = note.slice("corpusFtsIntegrity:".length).trim().startsWith("ok");
    } else if (note.startsWith("corpusDegradedCount=")) {
      const m = /^corpusDegradedCount=(\d+)/.exec(note);
      if (m) degradedCount = Number(m[1]);
    } else if (note.startsWith("storageReconcile:")) {
      const rest = note.slice("storageReconcile:".length).trim();
      if (rest.startsWith("ok")) reconcileOk = true;
      else if (rest.startsWith("corpusHotPresent=") || rest.startsWith("corpusMissingOnBoot")) reconcileOk = false;
    } else if (note.startsWith("corpusFreshness:")) {
      const rest = note.slice("corpusFreshness:".length).trim();
      const latest = /^latestEventAt=([^\s(]+)/.exec(rest);
      freshnessText = latest
        ? `最近一条对话记录于 ${formatIso(latest[1]!, "datetime")}。`
        : rest.startsWith("empty")
          ? "暂无已收录的对话。"
          : "暂时无法读取同步状态。";
    }
  }
  if (ftsOk === null && typeof doctor.corpusFtsOk === "boolean") {
    ftsOk = doctor.corpusFtsOk;
  }
  return { ftsOk, degradedCount, reconcileOk, freshnessText };
}

export interface HealthBackupSectionProps {
  readonly health: HealthDto | null;
  readonly doctor: DoctorDto | null;
  readonly doctorError?: string | null;
  readonly verifyingChain: boolean;
  readonly onVerifyChain: () => void;
  readonly backups: readonly BackupManifestDto[];
  readonly onReload: () => Promise<void>;
  readonly onError: (err: { readonly code: string; readonly message: string } | null) => void;
  readonly onNotice: (msg: string | null) => void;
}

export function HealthBackupSection(props: HealthBackupSectionProps): ReactNode {
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const doctorDiag = props.doctor ? parseDoctorDiagnostics(props.doctor) : null;
  const build = props.health?.build;
  const pluginVersion = props.health?.pluginVersion ?? build?.packageVersion ?? null;
  const shortCommit = shortGitCommit(build?.gitCommit);
  const buildTime = formatBuildTimeUtc(build?.builtAt);
  const dirtyNote = gitDirtyLabel(build?.gitDirty);
  const controlSchema = props.health?.databases.control;

  const runHotBackup = async (includeCorpus: boolean): Promise<void> => {
    const key = includeCorpus ? "backup:full" : "backup:fast";
    setBusyKey(key);
    props.onNotice(null);
    props.onError(null);
    const res = await superfishApi.runBackup({ includeCorpus, actor: "owner" });
    setBusyKey(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: res.message });
      return;
    }
    props.onNotice(`${includeCorpus ? "全量备份" : "快速备份"}已完成。`);
    await props.onReload();
  };

  return (
    <>
      <TrueBackupPanel isActive />
      <div className="sf-grid-3">
        {(["control", "memory", "corpus"] as const).map((dbKey) => {
          const info = props.health?.databases[dbKey];
          return (
            <div key={dbKey} className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <strong style={{ fontSize: 13 }}>{DB_LABEL_ZH[dbKey]}</strong>
                <Badge tone={!info ? "neutral" : info.ok ? "ok" : "danger"}>
                  {!info ? "检测中" : info.ok ? "健康" : "异常"}
                </Badge>
              </div>
              {info && !info.ok && (
                <div style={{ fontSize: 13, color: "var(--sf-danger)" }}>检查未通过，请查看技术详情。</div>
              )}
              {info && (
                <details className="sf-config-extra">
                  <summary>技术详情</summary>
                  <div className="sf-mono" style={{ fontSize: 13, color: "var(--sf-ink-3)", wordBreak: "break-all" }}>
                    架构版本 v{info.version} · 并发模式 {info.journalMode.toUpperCase()} ·{" "}
                    {info.foreignKeys ? "外键约束已启用" : "外键约束未启用"}
                    <br />
                    {info.detail}
                  </div>
                </details>
              )}
            </div>
          );
        })}
      </div>

      <div className="sf-grid-2">
        <div data-sf-cap="health.view" className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
            <strong style={{ fontSize: 15 }}>数据完整性检查</strong>
            <button
              type="button"
              className="sf-btn sf-btn-primary"
              onClick={props.onVerifyChain}
              disabled={props.verifyingChain}
            >
              {props.verifyingChain ? "校验中…" : "立即校验"}
            </button>
          </div>
          {props.doctorError ? (
            <div
              role="alert"
              style={{
                padding: "8px 10px",
                borderRadius: 7,
                background: "var(--sf-warn-soft)",
                border: "1px solid var(--sf-warn-border)",
                color: "var(--sf-warn)",
                fontSize: 13,
              }}
            >
              暂时无法读取检查结果，请点击「立即校验」重试。
            </div>
          ) : !props.doctor ? (
            <div style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>正在读取检查结果…</div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 13 }}>
              <div>
                内容校验：{" "}
                <Badge tone={props.doctor.hashCaliber.ok ? "ok" : "danger"}>
                  {props.doctor.hashCaliber.ok ? "一致" : "存在偏差"}
                </Badge>
              </div>
              <div>
                操作记录校验：{" "}
                <Badge tone={props.doctor.eventChain.ok ? "ok" : "danger"}>
                  {props.doctor.eventChain.ok
                    ? props.doctor.eventChain.verified > 0
                      ? `已校验 ${props.doctor.eventChain.verified}/${props.doctor.eventChain.total}`
                      : "正常"
                    : props.doctor.eventChain.verified > 0
                      ? "存在异常"
                      : "尚未校验"}
                </Badge>
              </div>
              {doctorDiag && doctorDiag.ftsOk !== null && (
                <div>
                  语料全文索引：{" "}
                  <Badge tone={doctorDiag.ftsOk ? "ok" : "danger"}>
                    {doctorDiag.ftsOk ? "正常" : "存在异常"}
                  </Badge>
                </div>
              )}
              <div>
                语料收录检查：{" "}
                <Badge tone={(doctorDiag?.degradedCount ?? 0) > 0 ? "warn" : "ok"}>
                  {(doctorDiag?.degradedCount ?? 0) > 0
                    ? `${doctorDiag!.degradedCount} 条不完整`
                    : "无异常"}
                </Badge>
              </div>
              {doctorDiag?.reconcileOk !== null && doctorDiag && (
                <div>
                  磁盘文件一致性：{" "}
                  <Badge tone={doctorDiag.reconcileOk ? "ok" : "warn"}>
                    {doctorDiag.reconcileOk ? "一致" : "存在差异"}
                  </Badge>
                </div>
              )}
              <div>
                旧版数据迁移：{" "}
                <Badge tone={props.doctor.etlReceiptPresent ? "ok" : "neutral"}>
                  {props.doctor.etlReceiptPresent ? "已归档" : "全新目录"}
                </Badge>
              </div>
              {doctorDiag?.reconcileOk === false && (
                <div style={{ fontSize: 13, color: "var(--sf-warn)" }}>
                  差异详情：请在「存储与语料」中查看目录检查结果。
                </div>
              )}
              {doctorDiag?.freshnessText && (
                <div style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
                  语料同步状态：{doctorDiag.freshnessText}
                </div>
              )}
            </div>
          )}
          <div className="sf-mono" style={{ color: "var(--sf-ink-3)", wordBreak: "break-all", fontSize: 13 }}>
            数据目录：{props.health?.dataDir ?? "—"}
          </div>
        </div>

        <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <strong style={{ fontSize: 15 }}>旧版在线备份（兼容入口）</strong>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              <button
                type="button"
                className="sf-btn sf-btn-primary"
                disabled={busyKey === "backup:fast" || busyKey === "backup:full"}
                onClick={() => void runHotBackup(false)}
              >
                <BusyLabel busy={busyKey === "backup:fast"} pending="备份中…">快速备份</BusyLabel>
              </button>
              <button
                type="button"
                className="sf-btn"
                disabled={busyKey === "backup:fast" || busyKey === "backup:full"}
                onClick={() => void runHotBackup(true)}
              >
                <BusyLabel busy={busyKey === "backup:full"} pending="备份中…">全量备份</BusyLabel>
              </button>
            </div>
          </div>
          <div style={{ fontSize: 13, color: "var(--sf-ink-2)" }}>
            旧版快速备份走引擎的 2.11 在线备份；3.0 主入口是上方的「执行三判据真备份」与「隔离恢复演练」（真备份含逐文件哈希与隔离恢复三判据）。
          </div>
          {props.backups.length === 0 ? (
            <div style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>暂无备份。</div>
          ) : (
            <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 190 }}>
              {props.backups.slice(0, 6).map((b) => {
                const isFast = b.mode === "fast" || b.includeCorpus === false;
                const volCount = b.corpusVolumesSummary?.length ?? 0;
                const missingVols = (b.corpusVolumesSummary ?? []).filter((v) => v.status === "missing").length;
                return (
                  <div
                    key={b.backupId}
                    style={{
                      padding: "7px 10px",
                      borderRadius: 7,
                      background: "var(--sf-surface-subtle)",
                      fontSize: 13,
                      display: "flex",
                      flexDirection: "column",
                      gap: 3,
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        <Badge tone={isFast ? "accent" : "ok"}>{isFast ? "快速备份" : "全量备份"}</Badge>
                        <span>{formatIso(b.createdAt, "datetime")} 快照</span>
                      </div>
                      <span className="sf-num" style={{ color: "var(--sf-ink-3)" }}>
                        {b.files.length} 库 · {formatBytes(b.files.reduce((s, f) => s + f.sizeBytes, 0))}
                      </span>
                    </div>
                    {volCount > 0 && (
                      <div style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
                        历史归档分卷：{volCount} 个 · {missingVols > 0 ? `缺失 ${missingVols} 个` : "完整"}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <strong style={{ fontSize: 15 }}>DSH 连接状态</strong>
          <Badge tone={props.health?.toolsProbe.state === "ok" ? "ok" : "warn"}>
            {props.health?.toolsProbe.state === "ok" ? `可用工具：${props.health.toolsProbe.count} 个` : "暂不可用"}
          </Badge>
        </div>
        <div style={{ fontSize: 13, color: "var(--sf-ink-2)", lineHeight: 1.7 }}>
          <div>
            插件版本：<span className="sf-mono">{pluginVersion ? `v${pluginVersion}` : "—"}</span>
            {" · "}构建号：<span className="sf-mono">{build?.buildId ?? "—"}</span>
            {build && shortCommit ? (
              <span title={build.gitCommit}>
                {" · "}提交：<span className="sf-mono">{shortCommit}</span>
                {dirtyNote ? `（${dirtyNote}）` : ""}
              </span>
            ) : null}
          </div>
          <div>
            构建时间：{buildTime || "—"}
            {" · "}数据结构版本：<span className="sf-mono">{props.health?.edition ?? "—"}</span>
            {controlSchema ? ` · user_version ${String(controlSchema.version)}` : ""}
          </div>
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
          {(props.health?.hostServices ?? []).map((svc) => (
            <Badge key={svc.name} tone={svc.present ? "ok" : "neutral"}>
              <StatusDot tone={svc.present ? "ok" : "neutral"} />
              <span>{HOST_SERVICE_ZH[svc.name] ?? svc.name}</span>
            </Badge>
          ))}
        </div>
      </div>
    </>
  );
}
