import { BusyLabel } from "../../components/BusyLabel.tsx";
/**
 * Settings Group 6: System Health, Integrity Verification & Tiered Hot Backup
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

function parseDoctorDiagnostics(doctor: DoctorDto): {
  readonly fts: { readonly ok: boolean; readonly detail: string } | null;
  readonly degradedCount: number | null;
  readonly degradedDetail: string | null;
  readonly reconcileOk: boolean | null;
  readonly reconcileDetail: string | null;
  readonly freshnessDetail: string | null;
} {
  let fts: { readonly ok: boolean; readonly detail: string } | null = null;
  let degradedCount: number | null = typeof doctor.corpusDegradedCount === "number" ? doctor.corpusDegradedCount : null;
  let degradedDetail: string | null = null;
  let reconcileOk: boolean | null = null;
  let reconcileDetail: string | null = null;
  let freshnessDetail: string | null = null;

  for (const note of doctor.notes ?? []) {
    if (note.startsWith("corpusFtsIntegrity:")) {
      const rest = note.slice("corpusFtsIntegrity:".length).trim();
      const ok = rest.startsWith("ok");
      fts = { ok, detail: rest };
    } else if (note.startsWith("corpusDegradedCount=")) {
      const m = /^corpusDegradedCount=(\d+)/.exec(note);
      if (m) degradedCount = Number(m[1]);
      degradedDetail = note.replace(/^corpusDegradedCount=\d+\s*/, "").trim() || `检测到 ${degradedCount ?? 0} 条降级记录`;
    } else if (note.startsWith("storageReconcile:")) {
      const rest = note.slice("storageReconcile:".length).trim();
      reconcileOk = rest.startsWith("ok");
      reconcileDetail = rest;
    } else if (note.startsWith("corpusFreshness:")) {
      freshnessDetail = note.slice("corpusFreshness:".length).trim();
    }
  }
  if (!fts && typeof doctor.corpusFtsOk === "boolean") {
    fts = { ok: doctor.corpusFtsOk, detail: doctor.corpusFtsOk ? "正常" : "检测到索引不一致" };
  }
  return { fts, degradedCount, degradedDetail, reconcileOk, reconcileDetail, freshnessDetail };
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
    const total = res.data.files.reduce((s, f) => s + f.sizeBytes, 0);
    const skippedText =
      res.data.skippedDatabases && res.data.skippedDatabases.length > 0
        ? `；已跳过大库：${res.data.skippedDatabases.join("、")}`
        : "";
    const volCount = res.data.corpusVolumesSummary?.length ?? 0;
    const volText = volCount > 0 ? `；附带 ${volCount} 个冷分卷 SHA-256 校验摘要` : "";
    props.onNotice(
      `${includeCorpus ? "全量热备" : "快速热备"}已完成（备份 ${res.data.files.length} 个数据库，共 ${formatBytes(total)}${skippedText}${volText}）。`,
    );
    await props.onReload();
  };

  return (
    <>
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
              <div style={{ fontSize: 13, color: "var(--sf-ink-2)" }}>
                架构版本 v{info?.version ?? "?"} · 并发模式 {info?.journalMode?.toUpperCase() ?? "?"} ·{" "}
                {info?.foreignKeys ? "外键约束已启用" : "外键未启用"}
              </div>
              <div style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>{info?.detail ?? "等待读取…"}</div>
            </div>
          );
        })}
      </div>

      <div className="sf-grid-2">
        <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
            <strong style={{ fontSize: 15 }}>数据完整性与防篡改核验</strong>
            <button
              type="button"
              className="sf-btn sf-btn-primary"
              onClick={props.onVerifyChain}
              disabled={props.verifyingChain}
            >
              {props.verifyingChain ? "核验全量事件链…" : "全量哈希链核验"}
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
              体检数据暂未就绪（{props.doctorError}），请点击右侧按钮重新核验。
            </div>
          ) : !props.doctor ? (
            <div style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>正在读取数据完整性校验状态…</div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 13 }}>
              <div>
                内容哈希校准：{" "}
                <Badge tone={props.doctor.hashCaliber.ok ? "ok" : "danger"}>
                  {props.doctor.hashCaliber.ok ? "全部一致通过" : "检测到偏差"}
                </Badge>
              </div>
              <div>
                事件哈希链：{" "}
                <Badge tone={props.doctor.eventChain.ok ? "ok" : "danger"}>
                  {props.doctor.eventChain.verified
                    ? `${props.doctor.eventChain.verified}/${props.doctor.eventChain.total} 全部通过`
                    : `共 ${props.doctor.eventChain.total} 条（点击右侧执行全量校验）`}
                </Badge>
              </div>
              {doctorDiag?.fts && (
                <div>
                  语料 FTS5 全文索引：{" "}
                  <Badge tone={doctorDiag.fts.ok ? "ok" : "danger"}>
                    {doctorDiag.fts.ok ? "完整性正常" : "检测到索引异常"}
                  </Badge>
                </div>
              )}
              <div>
                语料降级/截断记录：{" "}
                <Badge tone={(doctorDiag?.degradedCount ?? 0) > 0 ? "warn" : "ok"}>
                  {(doctorDiag?.degradedCount ?? 0) > 0
                    ? `${doctorDiag!.degradedCount} 条降级记录`
                    : "零降级记录"}
                </Badge>
              </div>
              {doctorDiag?.reconcileOk !== null && doctorDiag && (
                <div>
                  托管存储盘面自愈：{" "}
                  <Badge tone={doctorDiag.reconcileOk ? "ok" : "warn"}>
                    {doctorDiag.reconcileOk ? "盘面一致" : "发现盘面差异（详见存储与语料）"}
                  </Badge>
                </div>
              )}
              <div>
                历史迁移回执：{" "}
                <Badge tone={props.doctor.etlReceiptPresent ? "ok" : "neutral"}>
                  {props.doctor.etlReceiptPresent ? "已完整归档" : "全新数据目录"}
                </Badge>
              </div>
              {doctorDiag?.reconcileDetail && !doctorDiag.reconcileOk && (
                <div style={{ fontSize: 13, color: "var(--sf-warn)" }}>
                  盘面详情：{doctorDiag.reconcileDetail}
                </div>
              )}
              {doctorDiag?.freshnessDetail && (
                <div style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
                  语料鲜度：{doctorDiag.freshnessDetail}
                </div>
              )}
            </div>
          )}
          <div className="sf-mono" style={{ color: "var(--sf-ink-3)", wordBreak: "break-all", fontSize: 13 }}>
            数据路径：{props.health?.dataDir ?? "—"}
          </div>
        </div>

        <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <strong style={{ fontSize: 15 }}>分层在线热备份</strong>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              <button
                type="button"
                className="sf-btn sf-btn-primary"
                disabled={busyKey === "backup:fast" || busyKey === "backup:full"}
                onClick={() => void runHotBackup(false)}
              >
                <BusyLabel busy={busyKey === "backup:fast"} pending="快速热备中…">快速热备（控制+记忆，秒级）</BusyLabel>
              </button>
              <button
                type="button"
                className="sf-btn"
                disabled={busyKey === "backup:fast" || busyKey === "backup:full"}
                onClick={() => void runHotBackup(true)}
              >
                <BusyLabel busy={busyKey === "backup:full"} pending="全量热备中…">全量热备（含语料热库）</BusyLabel>
              </button>
            </div>
          </div>
          <div style={{ fontSize: 13, color: "var(--sf-ink-2)" }}>
            日常推荐「快速热备」秒级保护控制库与记忆库（自动附带 L2 冷分卷 SHA-256 校验清单）；大改前可选「全量热备」连同全域语料热库一并快照。
          </div>
          {props.backups.length === 0 ? (
            <div style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>暂无历史热备份快照。</div>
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
                        <Badge tone={isFast ? "accent" : "ok"}>{isFast ? "快速热备" : "全量热备"}</Badge>
                        <span>{formatIso(b.createdAt, "datetime")} 快照</span>
                      </div>
                      <span className="sf-num" style={{ color: "var(--sf-ink-3)" }}>
                        {b.files.length} 库 · {formatBytes(b.files.reduce((s, f) => s + f.sizeBytes, 0))}
                      </span>
                    </div>
                    {((b.skippedDatabases && b.skippedDatabases.length > 0) || volCount > 0) && (
                      <div style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
                        {b.skippedDatabases && b.skippedDatabases.length > 0
                          ? `已跳过大库：${b.skippedDatabases.join("、")}`
                          : ""}
                        {b.skippedDatabases && b.skippedDatabases.length > 0 && volCount > 0 ? " · " : ""}
                        {volCount > 0
                          ? `冷分卷校验摘要：${volCount} 卷${missingVols > 0 ? `（缺失 ${missingVols} 卷）` : "（全部在位）"}`
                          : ""}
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
          <strong style={{ fontSize: 15 }}>DSH 宿主能力连通状态</strong>
          <Badge tone={props.health?.toolsProbe.state === "ok" ? "ok" : "warn"}>
            工具注册表：{props.health?.toolsProbe.state === "ok" ? `${props.health.toolsProbe.count} 个工具` : "独立预览模式"}
          </Badge>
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
