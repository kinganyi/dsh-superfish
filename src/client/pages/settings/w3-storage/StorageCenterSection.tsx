/**
 * W3 设置与备份中心 · 存储总览 + 三判据真备份主界面。
 * 顶部是真实磁盘占用清单（(对 dataDir 有界遍历，字节来自后端），
 * 下方接入 TrueBackupPanel；外部目录纳管复用 M2 的「统一真相与路径」面板入口。
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { SfLoading } from "../../../components/SfLoading.tsx";
import { w3StorageApi, type W3StorageOverview } from "./api.ts";
import { TrueBackupPanel } from "./TrueBackupPanel.tsx";
import { W3_STORAGE_CSS } from "./styles.ts";
import { formatBytes } from "../../../utils/format.ts";
import { SfButton } from "../../../components/ui/SfButton.tsx";

export interface StorageCenterSectionProps {
  readonly isActive?: boolean;
  readonly onOpenGroup?: (id: string, subTab?: string) => void;
}

export function StorageCenterSection(props: StorageCenterSectionProps): ReactNode {
  const isActive = props.isActive !== false;
  const [overview, setOverview] = useState<W3StorageOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    const res = await w3StorageApi.overview();
    setLoading(false);
    if (!res.ok) {
      setError(res.message);
      return;
    }
    setOverview(res.data);
  }, []);

  useEffect(() => {
    if (isActive) void load();
  }, [isActive, load]);

  return (
    <section className="w3s-root" aria-label="存储与备份中心">
      <style>{W3_STORAGE_CSS}</style>
      <div className="w3s-card" data-setting-anchor="center-overview">
        <div className="w3s-row" style={{ justifyContent: "space-between" }}>
          <strong className="w3s-title">存储总览 · 空间占用清单</strong>
          <SfButton type="button"  disabled={loading} onClick={() => void load()}>
            {loading ? <SfLoading variant="compact" label="统计中…" /> : "重新统计"}
          </SfButton>
        </div>
        {error && <div role="alert" className="w3s-alert">存储占用读取失败：{error}</div>}
        {overview && (
          <>
            <div>
              当前存储根：<span className="w3s-mono">{overview.storageRoot}</span>
              <br />
              备份目录：<span className="w3s-mono">{overview.backupRoot}</span>
              <br />
              演练沙箱：<span className="w3s-mono">{overview.sandboxRoot}</span>
            </div>
            <table className="w3s-table">
              <thead>
                <tr>
                  <th>目录 / 文件</th>
                  <th>占用</th>
                  <th>文件数</th>
                  <th>说明</th>
                </tr>
              </thead>
              <tbody>
                {overview.usage.entries.map((entry) => (
                  <tr key={entry.key}>
                    <td>{entry.label}</td>
                    <td>{entry.exists ? formatBytes(entry.bytes) : "—"}</td>
                    <td>{entry.exists ? String(entry.files) : "—"}</td>
                    <td className="w3s-sub">
                      {!entry.exists ? "不存在" : entry.truncated ? "已到扫描上限（只统计了前一段）" : entry.kind === "file" ? "文件" : "目录"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="w3s-sub">
              合计 {formatBytes(overview.usage.totalBytes)} · 数据目录 {formatBytes(overview.usage.dataDirBytes)} · 扫描{" "}
              {overview.usage.scannedEntries} 项（深度上限 {overview.usage.limits.maxDepth}，条目上限 {overview.usage.limits.maxEntries}）
              {overview.usage.truncated ? " · 已达到统计上限，结果已截断" : ""}
              {overview.usage.disk ? ` · 磁盘可用 ${formatBytes(overview.usage.disk.availableBytes)} / 共 ${formatBytes(overview.usage.disk.totalBytes)}` : ""}
            </div>
          </>
        )}
        {/* 真正的「外部目录纳管」区块：容器立即挂载且不依赖 overview，慢接口返回后原位置填充真实内容。 */}
        <div data-setting-anchor="center-external">
          {overview ? (
            <>
              <strong>外部目录纳管：</strong>
              {overview.externalRoots.length === 0
                ? "尚未纳管外部目录。"
                : overview.externalRoots.map((root) => (
                    <span key={root.alias} className="w3s-chip" title={root.health.message}>
                      {root.alias} · {root.kind} · {root.health.status === "ok" ? "正常" : root.health.status === "missing" ? "目录不存在" : "不可读"}
                    </span>
                  ))}
            </>
          ) : (
            <span className="w3s-sub">{error ? "外部目录读取失败，重试后再查看。" : <SfLoading variant="inline" label="正在读取外部目录…" />}</span>
          )}
        </div>
        {overview && (
          <div className="w3s-row">
            <SfButton type="button"  onClick={() => props.onOpenGroup?.("storage")}>
              前往「存储与语料」管理
            </SfButton>
            <SfButton type="button"  onClick={() => props.onOpenGroup?.("w24gov", "truth")}>
              前往「协作与存储治理 → 统一真相与路径」
            </SfButton>
          </div>
        )}
        {!overview && !error && <div className="w3s-sub"><SfLoading variant="inline" label="正在统计存储占用……" /></div>}
      </div>
      <TrueBackupPanel isActive={isActive} />
    </section>
  );
}
