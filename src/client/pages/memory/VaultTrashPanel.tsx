import { useState, type ReactNode } from "react";
import {
  fetchSuperfish,
  jsonRequestInit,
  type VaultDocDetailDto,
  type VaultTrashEntryDto,
} from "../../api.ts";
import { Badge, ErrorBanner, SfGlassModal } from "../../components/Primitives.tsx";
import { formatIso } from "../../utils/format.ts";
import { AtlasIcon, Blank, Pending } from "./AtlasUI.tsx";

/**
 * v3.1 owner trash view: list archived documents, restore to the original path (refuses to
 * overwrite) and permanently purge only after an explicit second confirmation.
 */
export function VaultTrashPanel(props: {
  readonly entries: readonly VaultTrashEntryDto[];
  readonly loading: boolean;
  readonly error: { readonly code: string; readonly message: string } | null;
  readonly onRetry: () => void | Promise<void>;
  readonly onNotice: (message: string) => void;
  readonly onError: (error: { readonly code: string; readonly message: string }) => void;
  readonly onRestored: (doc: VaultDocDetailDto) => void | Promise<void>;
  readonly onPurged: () => void | Promise<void>;
}): ReactNode {
  const { entries, loading, error } = props;
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [purgeTarget, setPurgeTarget] = useState<VaultTrashEntryDto | null>(null);
  const [purging, setPurging] = useState<boolean>(false);
  const [purgeError, setPurgeError] = useState<string>("");

  const restore = async (entry: VaultTrashEntryDto): Promise<void> => {
    if (restoringId !== null || purging) return;
    setRestoringId(entry.trashId);
    try {
      const res = await fetchSuperfish<VaultDocDetailDto>(
        `/vault/trash/${encodeURIComponent(entry.trashId)}/restore`,
        jsonRequestInit({}),
      );
      if (!res.ok) {
        props.onError({ code: res.code, message: `恢复失败：${res.message}` });
        return;
      }
      props.onNotice(
        `已恢复知识库文档「${res.data.title}」到 ${res.data.relPath}（docId、AI 可见性与全部历史版本保持不变）。`,
      );
      await props.onRestored(res.data);
    } finally {
      setRestoringId(null);
    }
  };

  const confirmPurge = async (): Promise<void> => {
    const target = purgeTarget;
    if (!target || purging) return;
    setPurging(true);
    setPurgeError("");
    try {
      const res = await fetchSuperfish<{ readonly trashId: string; readonly versionCount: number }>(
        `/vault/trash/${encodeURIComponent(target.trashId)}/purge`,
        jsonRequestInit({ confirm: true, reason: "owner_trash_purge" }),
      );
      if (!res.ok) {
        const message = `彻底删除失败：${res.message}`;
        setPurgeError(message);
        props.onError({ code: res.code, message });
        return;
      }
      setPurgeTarget(null);
      props.onNotice(
        `已彻底删除回收站文档「${target.title}」（${target.originalRelPath}）及 ${res.data.versionCount} 个历史版本，并写入删除墓碑。`,
      );
      await props.onPurged();
    } finally {
      setPurging(false);
    }
  };

  return (
    <section className="atlas-frame" aria-label="知识库回收站">
      <div className="atlas-tools">
        <strong><AtlasIcon name="trash" /> 回收站</strong>
        <span className="atlas-meta">
          移入回收站的文档保留真实 Markdown 文件与全部历史版本；不会自动过期，仅 Owner 可恢复或彻底删除。
        </span>
        <button type="button" className="sf-btn sf-btn-sm sf-btn-soft" onClick={() => void props.onRetry()}>
          刷新
        </button>
      </div>
      <div className="atlas-scroll">
        {error ? (
          <ErrorBanner inline {...error} onRetry={() => void props.onRetry()} />
        ) : loading && entries.length === 0 ? (
          <Pending label="读取回收站…" />
        ) : entries.length === 0 ? (
          <Blank title="回收站为空">从文档工具栏「移入回收站」的文档会出现在这里，可恢复原路径与版本史。</Blank>
        ) : (
          entries.map((entry) => (
            <section key={entry.trashId} className="atlas-trash-card" aria-label={`回收站文档 ${entry.title}`}>
              <div className="atlas-row">
                <div className="atlas-row">
                  <AtlasIcon name="doc" />
                  <strong>{entry.title}</strong>
                  <Badge tone="neutral">{entry.versionCount} 个版本</Badge>
                  <Badge tone={entry.priorAiVisible ? "ok" : "warn"}>
                    {entry.priorAiVisible ? "原 AI 可见" : "原仅人类可见"}
                  </Badge>
                </div>
                <div className="atlas-row">
                  <button type="button" className="sf-btn sf-btn-sm sf-btn-primary"
                    disabled={restoringId !== null || purging}
                    onClick={() => void restore(entry)}>
                    {restoringId === entry.trashId ? "恢复中…" : "恢复"}
                  </button>
                  <button type="button" className="sf-btn sf-btn-sm sf-btn-ghost"
                    disabled={restoringId !== null || purging}
                    onClick={() => { setPurgeError(""); setPurgeTarget(entry); }}>
                    彻底删除
                  </button>
                </div>
              </div>
              <div className="atlas-meta sf-mono">{entry.originalRelPath}</div>
              <div className="atlas-meta">
                删除于 {formatIso(entry.deletedAt, "minute")} · {entry.deletedBy}
                {entry.reason ? ` · 原因：${entry.reason}` : ""} · {entry.sizeBytes} 字节 · SHA-256{" "}
                {entry.sourceSha256.slice(0, 12)}…
              </div>
            </section>
          ))
        )}
      </div>
      <SfGlassModal
        open={purgeTarget !== null}
        title="彻底删除回收站文档？"
        width={580}
        onClose={() => { if (!purging) setPurgeTarget(null); }}
        subtitle="此操作不可撤销：将删除回收站内的真实 Markdown 文件、全部历史版本与回收站记录，并写入删除墓碑。"
        footer={
          <>
            <button type="button" className="sf-btn sf-btn-ghost" disabled={purging}
              onClick={() => setPurgeTarget(null)}>取消</button>
            <button type="button" className="sf-btn sf-btn-primary" disabled={purging}
              onClick={() => void confirmPurge()}>
              {purging ? "删除中…" : "确认彻底删除"}
            </button>
          </>
        }
      >
        {purgeTarget && (
          <div className="atlas-form">
            {purgeError && <ErrorBanner code="VAULT_PURGE_FAILED" message={purgeError} onDismiss={() => setPurgeError("")} />}
            <div><strong>{purgeTarget.title}</strong></div>
            <div className="atlas-meta sf-mono">{purgeTarget.originalRelPath}</div>
            <div className="atlas-meta">
              将删除 {purgeTarget.versionCount} 个历史版本（当前 v{purgeTarget.originalVersion}），
              文件大小 {purgeTarget.sizeBytes} 字节；恢复将不再可能。
            </div>
            <div className="atlas-meta">
              删除后同名路径可由 Owner 重新新建文档（新建会显式清除该墓碑）。
            </div>
          </div>
        )}
      </SfGlassModal>
    </section>
  );
}
