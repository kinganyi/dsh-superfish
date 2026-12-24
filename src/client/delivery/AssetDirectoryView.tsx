/**
 * 成果区目录视图（剧本 8）：
 * - 默认聚合各会话自己的工作区成果目录（目录、来源工作区、大小），可切换「按 KR 归集」；
 * - 「编辑原文」按钮永不灰置，点击直接展开 `<textarea>` 编辑原文，保存走 `POST /asset-edit`，
 *   成功后显示「由你手动编辑」来源标签与新内容哈希版本信息。
 */
import { useCallback, useEffect, useState, type ReactElement } from "react";
import { createDeliveryApi } from "./api.ts";
import type { AssetDirEntry } from "./types.ts";

export interface AssetDirectoryViewProps {
  readonly projectKey?: string;
  readonly apiBase?: string;
  readonly compact?: boolean;
  readonly active?: boolean;
}

interface EditedMeta {
  readonly hash: string;
  readonly sourceLabel: string;
}

export function AssetDirectoryView(props: AssetDirectoryViewProps): ReactElement {
  const api = createDeliveryApi(props.apiBase);
  const [entries, setEntries] = useState<AssetDirEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [groupByKr, setGroupByKr] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftText, setDraftText] = useState("");
  const [savingId, setSavingId] = useState<string | null>(null);
  const [editedMeta, setEditedMeta] = useState<Record<string, EditedMeta>>({});
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await api.getAssetDirectory(props.projectKey);
      setEntries(res.items ?? []);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "成果区目录加载失败");
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- api 实例按 apiBase 稳定
  }, [api.baseUrl, props.projectKey]);

  useEffect(() => {
    if (props.active === false) return;
    void load();
  }, [load, props.active]);

  const handleSave = async (entry: AssetDirEntry): Promise<void> => {
    if (savingId !== null) return;
    setSavingId(entry.entryId);
    setNotice(null);
    setLoadError(null);
    try {
      const res = await api.editAsset({ entryId: entry.entryId, content: draftText });
      setEntries((prev) =>
        prev.map((it) =>
          it.entryId === entry.entryId
            ? {
                ...it,
                ...res.entry,
                editedByUser: true,
                contentText: res.entry?.contentText ?? draftText,
              }
            : it,
        ),
      );
      setEditedMeta((prev) => ({
        ...prev,
        [entry.entryId]: {
          hash: res.newContentHash || "",
          sourceLabel: res.sourceLabel || "由你手动编辑",
        },
      }));
      setEditingId(null);
      setNotice(`已保存「${entry.fileName}」的修改，生成新版本`);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "保存失败，请稍后重试");
    } finally {
      setSavingId(null);
    }
  };

  const renderRow = (entry: AssetDirEntry): ReactElement => {
    const meta = editedMeta[entry.entryId];
    const showEditedBadge = entry.editedByUser || Boolean(meta);
    const isEditing = editingId === entry.entryId;
    return (
      <div
        key={entry.entryId}
        className="sf-dl-subpanel"
        data-testid={`asset-row-${entry.entryId}`}
        data-edited-by-user={showEditedBadge ? "true" : "false"}
        style={{ padding: props.compact ? 9 : 11, display: "flex", flexDirection: "column", gap: 7 }}
      >
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <div style={{ display: "flex", flexDirection: "column", gap: 3, minWidth: 0, flex: "1 1 220px" }}>
            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
              <strong style={{ fontSize: 13, color: "var(--dl-ink)" }}>{entry.fileName}</strong>
              {showEditedBadge ? (
                <span className="sf-dl-badge" data-tone="warn" data-testid={`edited-badge-${entry.entryId}`}>
                  {meta?.sourceLabel ?? "由你手动编辑"}
                </span>
              ) : null}
            </div>
            <div className="sf-dl-muted" style={{ fontSize: 12 }}>
              <span data-testid={`asset-dir-${entry.entryId}`}>目录：{entry.relativeDir}</span>
              <span> · 来源工作区：{entry.workspaceLabel}</span>
              <span> · 大小：{entry.sizeText}</span>
            </div>
            {meta?.hash ? (
              <div className="sf-dl-muted sf-dl-mono" data-testid={`asset-version-hash-${entry.entryId}`} style={{ fontSize: 11.5 }}>
                新版本内容指纹：{meta.hash.slice(0, 12)}
              </div>
            ) : null}
          </div>
          <div style={{ display: "flex", gap: 6 }}>
            <button
              type="button"
              className="sf-dl-btn sf-dl-btn-sm"
              data-testid={`edit-asset-btn-${entry.entryId}`}
              onClick={() => {
                // 「编辑原文」绝不灰置，点击立即载入文本可编辑
                setEditingId(entry.entryId);
                setDraftText(entry.contentText ?? "");
                setNotice(null);
                setLoadError(null);
              }}
            >
              编辑原文
            </button>
          </div>
        </div>

        {isEditing ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <textarea
              className="sf-dl-textarea"
              aria-label={`编辑原文 ${entry.fileName}`}
              data-testid={`asset-textarea-${entry.entryId}`}
              value={draftText}
              onChange={(e) => setDraftText(e.target.value)}
              rows={5}
            />
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
              <button type="button" className="sf-dl-btn sf-dl-btn-sm" onClick={() => setEditingId(null)}>
                取消
              </button>
              <button
                type="button"
                className="sf-dl-btn sf-dl-btn-sm sf-dl-btn-primary"
                data-testid={`save-asset-btn-${entry.entryId}`}
                disabled={savingId === entry.entryId}
                onClick={() => void handleSave(entry)}
              >
                保存
              </button>
            </div>
          </div>
        ) : entry.contentText ? (
          <div className="sf-dl-muted" style={{ fontSize: 12, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
            {entry.contentText.length > 120 ? `${entry.contentText.slice(0, 120)}…` : entry.contentText}
          </div>
        ) : null}
      </div>
    );
  };

  // 按 KR 归集分组
  const krGroups = new Map<string, AssetDirEntry[]>();
  for (const e of entries) {
    const key = e.krId || "__unassigned__";
    const arr = krGroups.get(key) ?? [];
    arr.push(e);
    krGroups.set(key, arr);
  }

  return (
    <div className="sf-dl-asset-dir" data-testid="asset-directory-view" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <div className="sf-dl-muted" style={{ fontSize: 12 }}>
          默认聚合各会话自己的工作区成果目录，无需额外绑定目录。
        </div>
        <div style={{ display: "flex", gap: 6 }}>
          <button
            type="button"
            className={groupByKr ? "sf-dl-btn sf-dl-btn-sm sf-dl-btn-primary" : "sf-dl-btn sf-dl-btn-sm"}
            aria-pressed={groupByKr}
            data-testid="group-by-kr-btn"
            onClick={() => setGroupByKr((v) => !v)}
          >
            按 KR 归集
          </button>
          <button type="button" className="sf-dl-btn sf-dl-btn-sm" onClick={() => void load()}>
            刷新目录
          </button>
        </div>
      </div>

      {loading && entries.length === 0 ? <div className="sf-dl-muted">正在读取成果区目录…</div> : null}
      {loadError ? <div className="sf-dl-notice-err" role="alert">{loadError}</div> : null}
      {notice ? <div className="sf-dl-notice-ok" data-testid="asset-save-notice">{notice}</div> : null}

      {!groupByKr ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }} data-testid="asset-workspace-list">
          {entries.map(renderRow)}
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }} data-testid="asset-kr-groups">
          {[...krGroups.entries()].map(([krId, list]) => (
            <div key={krId} className="sf-dl-panel" style={{ padding: 10, display: "flex", flexDirection: "column", gap: 8 }}>
              <strong style={{ fontSize: 12.5 }}>{krId === "__unassigned__" ? "未关联成果项" : `成果项：${krId}`}</strong>
              {list.map(renderRow)}
            </div>
          ))}
        </div>
      )}
      {!loading && entries.length === 0 && !loadError ? (
        <div className="sf-dl-muted">暂无成果文件记录。</div>
      ) : null}
    </div>
  );
}
