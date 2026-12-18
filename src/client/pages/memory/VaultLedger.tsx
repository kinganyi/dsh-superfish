import type { VaultBrokenLinkDto, VaultImportBatchDto } from "../../api.ts";
import { Badge, ErrorBanner, SfConfirmAction } from "../../components/Primitives.tsx";
import type { UseSwrSuperfishResult } from "../../hooks/useSwrSuperfish.ts";
import { formatIso } from "../../utils/format.ts";
import { AtlasIcon, Blank, Pending } from "./AtlasUI.tsx";

/** Never show raw machine reasons; the default console rollback needs no extra label. */
function rollbackReasonText(reason: string | null): string | null {
  const text = (reason ?? "").trim();
  if (!text) return null;
  if (text === "owner_console_rollback" || text === "owner_rollback") return "手动回滚";
  if (/^[A-Za-z0-9_.:-]+$/.test(text)) return null;
  return text;
}

export function VaultLedger(props: {
  links: UseSwrSuperfishResult<readonly VaultBrokenLinkDto[]>;
  batches: UseSwrSuperfishResult<readonly VaultImportBatchDto[]>;
  onOpen: (id: string, line?: number) => void;
  onRollback: (id: string) => Promise<void>;
  rolling: string | null;
  onIngest: () => void;
}) {
  const { links, batches, onOpen, onRollback, rolling, onIngest } = props;
  return (
    <section className="atlas-ledger" aria-label="断链检查与录入记录">
      <section className="atlas-frame">
        <div className="atlas-tools">
          <strong><AtlasIcon name="link" /> 断链检查</strong>
          {links.data && <Badge tone={links.data.length > 0 ? "warn" : "ok"}>{links.data.length} 处断链</Badge>}
        </div>
        <div className="atlas-scroll">
          {links.error ? <ErrorBanner inline {...links.error} onRetry={links.refresh} /> :
            links.isLoading ? <Pending label="正在检查链接…" /> :
            !links.data?.length ? <Blank title="没有断链" /> :
            links.data.map((bl) => (
              <section key={bl.linkId} className="atlas-log">
                <div className="atlas-row">
                  <Badge tone={bl.resolution === "missing" ? "warn" : "danger"}>
                    {bl.resolution === "missing" ? "目标缺失" : "多个匹配"}
                  </Badge>
                  <strong>{bl.targetRaw.startsWith("[[") ? bl.targetRaw : `[[${bl.targetRaw}]]`}</strong>
                </div>
                <div className="atlas-meta">{bl.docRelPath}</div>
                {bl.candidates.length > 0 && <details>
                  <summary>查看 {bl.candidates.length} 个匹配路径</summary>
                  {bl.candidates.map((path) => <div key={path}>{path}</div>)}
                </details>}
                <button type="button" className="sf-btn sf-btn-sm sf-btn-soft"
                  onClick={() => onOpen(bl.docId, bl.lineNo)}>
                  打开源文档 · 第 {bl.lineNo} 行
                </button>
              </section>
            ))}
        </div>
      </section>
      <section className="atlas-frame">
        <div className="atlas-tools">
          <strong><AtlasIcon name="ops" /> 录入记录 {batches.data?.length}</strong>
          <button type="button" className="sf-btn sf-btn-soft sf-btn-sm" onClick={onIngest}>批量录入</button>
        </div>
        <div className="atlas-scroll">
          {batches.error ? <ErrorBanner inline {...batches.error} onRetry={batches.refresh} /> :
            batches.isLoading ? <Pending label="正在加载录入记录…" /> :
            !batches.data?.length ? <Blank title="暂无录入记录" /> :
            batches.data.map((batch) => (
              <section className="atlas-log" key={batch.batchId}>
                <div className="atlas-split">
                  <div className="atlas-row">
                    <Badge tone={batch.status === "committed" ? "ok" : "neutral"}>
                      {batch.status === "committed" ? "已提交" : "已回滚"}
                    </Badge>
                    <strong>{batch.sourceLabel}</strong>
                  </div>
                  {batch.status === "committed" && (
                    <SfConfirmAction label="整批回滚" confirmLabel="确认整批回滚" cancelLabel="取消" busyLabel="回滚中…"
                      busy={rolling === batch.batchId} disabled={rolling !== null && rolling !== batch.batchId}
                      onConfirm={() => onRollback(batch.batchId)} />
                  )}
                </div>
                <div className="atlas-meta">
                  录入于 {formatIso(batch.createdAt)}
                  {batch.rolledBackAt && ` · 回滚于 ${formatIso(batch.rolledBackAt)}`}
                  {rollbackReasonText(batch.rollbackReason) && ` · 原因：${rollbackReasonText(batch.rollbackReason)}`}
                </div>
                <details>
                  <summary>{batch.files.length} 个文件 · {batch.files[0]}</summary>
                  {batch.files.map((path) => <div key={path}>{path}</div>)}
                </details>
              </section>
            ))}
        </div>
      </section>
    </section>
  );
}
