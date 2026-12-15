import type { VaultBrokenLinkDto, VaultImportBatchDto } from "../../api.ts";
import { Badge, ErrorBanner, SfConfirmAction } from "../../components/Primitives.tsx";
import type { UseSwrSuperfishResult } from "../../hooks/useSwrSuperfish.ts";
import { formatIso } from "../../utils/format.ts";
import { AtlasIcon, Blank, Pending } from "./AtlasUI.tsx";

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
    <section className="atlas-ledger" aria-label="断链巡检与入库批次账本">
      <section className="atlas-frame">
        <div className="atlas-tools">
          <strong><AtlasIcon name="link" /> 断链巡检</strong>
          {links.data && <Badge tone={links.data.length > 0 ? "warn" : "ok"}>{links.data.length} 处断链</Badge>}
        </div>
        <div className="atlas-scroll">
          {links.error ? <ErrorBanner inline {...links.error} onRetry={links.refresh} /> :
            links.isLoading ? <Pending label="正在巡检双向链接…" /> :
            !links.data?.length ? <Blank title="双向链接均已解析">当前没有断链。</Blank> :
            links.data.map((bl) => (
              <section key={bl.linkId} className="atlas-log">
                <div className="atlas-row">
                  <Badge tone={bl.resolution === "missing" ? "warn" : "danger"}>
                    {bl.resolution === "missing" ? "缺失目标" : "多目标歧义"}
                  </Badge>
                  <strong>{bl.targetRaw.startsWith("[[") ? bl.targetRaw : `[[${bl.targetRaw}]]`}</strong>
                </div>
                <div className="atlas-meta">{bl.docRelPath}</div>
                {bl.candidates.length > 0 && <details>
                  <summary>查看 {bl.candidates.length} 个候选路径</summary>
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
          <strong><AtlasIcon name="ops" /> 入库记录 {batches.data?.length}</strong>
          <button type="button" className="sf-btn sf-btn-soft sf-btn-sm" onClick={onIngest}>批量录入</button>
        </div>
        <div className="atlas-scroll">
          {batches.error ? <ErrorBanner inline {...batches.error} onRetry={batches.refresh} /> :
            batches.isLoading ? <Pending label="正在读取入库记录…" /> :
            !batches.data?.length ? <Blank title="还没有导入记录">录入飞书或 Markdown 原文后，可在这里查看和回滚。</Blank> :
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
                  提交 {formatIso(batch.createdAt)}
                  {batch.rolledBackAt && ` · 回滚 ${formatIso(batch.rolledBackAt)}`}
                  {batch.rollbackReason && ` · 原因 ${batch.rollbackReason}`}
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
