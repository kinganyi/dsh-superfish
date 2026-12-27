/**
 * W3 设置与备份中心 · 三判据真备份 + 隔离恢复演练（主线）。
 *
 * 数据全部来自真实后端 /superfish/api/w3/storage/backup/*（BackupOrchestrator +
 * RestoreVerification）：三判据报告三项全过才回 ok:true，失败如实展示 detailZh，绝不涂绿。
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { w3StorageApi, type W3BackupSummary, type W3DrillReport, type W3BackupRunResult } from "./api.ts";
import { W3_STORAGE_CSS } from "./styles.ts";

export interface TrueBackupPanelProps {
  readonly isActive?: boolean;
}

function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "—";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function fmtTime(iso: string): string {
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString("zh-CN", { hour12: false });
  } catch {
    return iso;
  }
}

function CriteriaList(props: { readonly report: W3DrillReport }): ReactNode {
  return (
    <div data-testid="w3-drill-report" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <strong>三判据逐项结果</strong>
      {props.report.criteria.map((c) => (
        <div key={c.criterion} className="w3s-row" style={{ alignItems: "flex-start" }}>
          <span className={c.ok ? "w3s-ok" : "w3s-bad"} aria-label={c.ok ? "通过" : "未通过"}>
            {c.ok ? "✓ 通过" : "✗ 未通过"}
          </span>
          <span>
            判据 {c.criterion} · {c.label}
          </span>
          {!c.ok && c.detailZh ? <span className="w3s-mono w3s-bad">{c.detailZh}</span> : null}
        </div>
      ))}
      <div className={props.report.ok ? "w3s-ok" : "w3s-bad"}>
        {props.report.ok
          ? `三判据全过：ok=true（重放迁移 ${props.report.replayed ? "已完成" : "未执行"}，耗时 ${props.report.durationMs} ms）`
          : `演练未通过：ok=false${props.report.code ? ` · ${props.report.code}` : ""}（${props.report.replayed ? "已重放" : "未重放"}）`}
      </div>
    </div>
  );
}

export function TrueBackupPanel(props: TrueBackupPanelProps): ReactNode {
  const isActive = props.isActive !== false;
  const [backups, setBackups] = useState<readonly W3BackupSummary[]>([]);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [lastRun, setLastRun] = useState<W3BackupRunResult | null>(null);
  const [report, setReport] = useState<W3DrillReport | null>(null);
  const [verifyNote, setVerifyNote] = useState<Record<string, string>>({});

  const loadList = useCallback(async (verify: boolean): Promise<void> => {
    setListLoading(true);
    setListError(null);
    const res = await w3StorageApi.backupList(verify);
    setListLoading(false);
    if (!res.ok) {
      setListError(res.message);
      return;
    }
    setBackups(res.data.backups);
  }, []);

  useEffect(() => {
    if (isActive) void loadList(true);
  }, [isActive, loadList]);

  const runBackup = async (): Promise<void> => {
    setBusy("run");
    setError(null);
    setNotice(null);
    setReport(null);
    setLastRun(null);
    const res = await w3StorageApi.backupRun();
    setBusy(null);
    if (!res.ok) {
      setError(res.message);
      return;
    }
    setLastRun(res.data);
    setNotice(`三判据真备份完成：${res.data.backupId}（${res.data.fileCount} 个文件，${fmtBytes(res.data.totalBytes)}）`);
    await loadList(true);
  };

  const verifyOne = async (backupId: string): Promise<void> => {
    setBusy(`verify:${backupId}`);
    setError(null);
    const res = await w3StorageApi.backupVerify(backupId);
    setBusy(null);
    if (!res.ok) {
      setError(res.message);
      return;
    }
    setVerifyNote((prev) => ({
      ...prev,
      [backupId]: res.data.verified ? "复核通过：清单与逐文件哈希一致" : `复核未通过：${res.data.mismatches.join("；") || "清单不一致"}`,
    }));
  };

  const drill = async (backupId: string): Promise<void> => {
    setBusy(`drill:${backupId}`);
    setError(null);
    setNotice(null);
    setReport(null);
    const res = await w3StorageApi.backupDrill(backupId);
    setBusy(null);
    if (!res.ok) {
      setError(res.message);
      return;
    }
    setReport(res.data);
  };

  return (
    <section className="w3s-root" aria-label="三判据真备份与隔离恢复演练">
      <style>{W3_STORAGE_CSS}</style>
      <div className="w3s-card">
        <div className="w3s-row" style={{ justifyContent: "space-between" }}>
          <strong className="w3s-title">三判据真备份（3.0）</strong>
          <button type="button" className="w3s-btn w3s-btn-primary" disabled={busy !== null} onClick={() => void runBackup()}>
            {busy === "run" ? "正在执行三判据真备份…" : "执行三判据真备份"}
          </button>
        </div>
        <p className="w3s-sub">
          每次真备份覆盖 control / memory / corpus 三库、文档附件与配置清单，逐文件记录内容哈希并生成 manifest 清单。
          恢复演练只在隔离临时沙箱里恢复并重放迁移，三判据全过才报 ok=true：
        </p>
        <ol className="w3s-list">
          <li>判据 1 · 文件与哈希完整核对</li>
          <li>判据 2 · 事件哈希链完整性</li>
          <li>判据 3 · 核心业务回读冒烟</li>
        </ol>
        <p className="w3s-sub">
          隔离恢复演练只写 <span className="w3s-mono">backup-sandboxes</span> 下的一次性沙箱，绝不覆盖正在使用的正式库。
        </p>
        {error && <div role="alert" className="w3s-alert">操作未成功：{error}</div>}
        {notice && <div role="status" className="w3s-ok">{notice}</div>}
        {lastRun && (
          <div role="status" className="w3s-card" style={{ background: "var(--sf-surface-subtle)" }}>
            <strong>最近一次真备份结果</strong>
            <div>备份编号：<span className="w3s-mono">{lastRun.backupId}</span></div>
            <div>备份目录：<span className="w3s-mono">{lastRun.backupDir}</span></div>
            <div>
              文件 {lastRun.fileCount} 个 · 共 {fmtBytes(lastRun.totalBytes)} · 耗时 {lastRun.durationMs} ms · 清单哈希{" "}
              <span className="w3s-mono">{lastRun.manifestSha256.slice(0, 16)}…</span>
            </div>
            <div>
              三库大小：control {fmtBytes(lastRun.databaseSizes.control)} · memory {fmtBytes(lastRun.databaseSizes.memory)} · corpus{" "}
              {fmtBytes(lastRun.databaseSizes.corpus)}
            </div>
            <div className="w3s-ok">自校验通过：清单、哈希与文件一致。</div>
            {lastRun.warnings.length > 0 && <div className="w3s-sub">提示：{lastRun.warnings.join("；")}</div>}
          </div>
        )}
      </div>

      <div className="w3s-card">
        <div className="w3s-row" style={{ justifyContent: "space-between" }}>
          <strong className="w3s-title">真备份历史</strong>
          <button type="button" className="w3s-btn" disabled={listLoading} onClick={() => void loadList(true)}>
            {listLoading ? "复核中…" : "刷新并复核"}
          </button>
        </div>
        {listError && <div role="alert" className="w3s-alert">备份列表读取失败：{listError}</div>}
        {backups.length === 0 ? (
          <div className="w3s-sub">{listLoading ? "正在读取备份……" : "还没有真备份，点击上方「执行三判据真备份」生成第一份。"}</div>
        ) : (
          <table className="w3s-table">
            <thead>
              <tr>
                <th>备份编号</th>
                <th>创建时间</th>
                <th>大小</th>
                <th>复核</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {backups.map((b) => (
                <tr key={b.backupId}>
                  <td className="w3s-mono">{b.backupId}</td>
                  <td>{fmtTime(b.createdAt)}</td>
                  <td>
                    {b.fileCount} 文件 · {fmtBytes(b.totalBytes)}
                    <br />
                    <span className="w3s-sub">
                      三库 {fmtBytes(b.databaseSizes.control)} / {fmtBytes(b.databaseSizes.memory)} / {fmtBytes(b.databaseSizes.corpus)}
                    </span>
                  </td>
                  <td>
                    {b.verified === true ? <span className="w3s-ok">已复核通过</span> : b.verified === false ? (
                      <span className="w3s-bad">复核未通过：{b.mismatches.join("；")}</span>
                    ) : (
                      <span className="w3s-sub">未复核</span>
                    )}
                    {verifyNote[b.backupId] && <div>{verifyNote[b.backupId]}</div>}
                  </td>
                  <td>
                    <div className="w3s-row">
                      <button
                        type="button"
                        className="w3s-btn"
                        disabled={busy !== null}
                        onClick={() => void verifyOne(b.backupId)}
                      >
                        {busy === `verify:${b.backupId}` ? "复核中…" : "复核"}
                      </button>
                      <button
                        type="button"
                        className="w3s-btn w3s-btn-primary"
                        disabled={busy !== null}
                        onClick={() => void drill(b.backupId)}
                      >
                        {busy === `drill:${b.backupId}` ? "演练中…" : "隔离恢复演练"}
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {report && (
        <div className="w3s-card" role="status">
          <strong className="w3s-title">隔离恢复演练报告 · {report.backupId}</strong>
          <CriteriaList report={report} />
          {report.mismatches.length > 0 && (
            <div className="w3s-sub">原始不符项：<span className="w3s-mono">{report.mismatches.join("；")}</span></div>
          )}
          {report.warnings.length > 0 && <div className="w3s-sub">提示：{report.warnings.join("；")}</div>}
          <div className="w3s-sub">
            演练编号 {report.drillId} · {fmtTime(report.at)} · 沙箱已清理 {report.sandboxCleaned ? "是" : "否"}
          </div>
        </div>
      )}
    </section>
  );
}
