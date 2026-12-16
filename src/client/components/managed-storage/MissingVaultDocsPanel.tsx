import { BusyLabel } from "../BusyLabel.tsx";
/**
 * Shared Missing Vault Documents Self-Healing Panel
 * (`src/client/components/managed-storage/MissingVaultDocsPanel.tsx`).
 *
 * Eliminates cross-page duplication between `MemoryVaultPage` and `SettingsPage`
 * for one-click snapshot restoration and double-confirmed permanent tombstone deletion.
 */
import { useState, type ReactNode } from "react";
import { superfishApi, type VaultMissingDocDto } from "../../api.ts";
import { formatIso } from "../../utils/format.ts";
import { Badge, InlineConfirmButton } from "../Primitives.tsx";

export interface MissingVaultDocsPanelProps {
  readonly missingDocs: readonly VaultMissingDocDto[];
  readonly heading?: string;
  readonly maxHeight?: number;
  readonly cardTone?: "surface" | "warn";
  readonly onChanged: () => Promise<void> | void;
  readonly onError: (err: { readonly code: string; readonly message: string }) => void;
  readonly onNotice: (msg: string) => void;
}

export function MissingVaultDocsPanel(props: MissingVaultDocsPanelProps): ReactNode {
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [confirmDeleteDocId, setConfirmDeleteDocId] = useState<string | null>(null);

  if (props.missingDocs.length === 0) return null;

  const handleRestore = async (doc: VaultMissingDocDto): Promise<void> => {
    setBusyKey(`restore:${doc.docId}`);
    const res = await superfishApi.restoreMissingVaultDoc(doc.docId);
    setBusyKey(null);
    if (!res.ok) {
      props.onError({
        code: res.code,
        message: `从快照还原「${doc.title}」失败：${res.message}`,
      });
      return;
    }
    setConfirmDeleteDocId(null);
    props.onNotice(
      `已从历史快照 v${res.data.restoredVersion} 一键还原「${doc.title}」至磁盘（${res.data.relPath}），全文索引已恢复。`,
    );
    await props.onChanged();
  };

  const handleConfirmDelete = async (doc: VaultMissingDocDto): Promise<void> => {
    setBusyKey(`delete:${doc.docId}`);
    const res = await superfishApi.confirmDeleteMissingVaultDoc(doc.docId, "owner_confirmed_delete");
    setBusyKey(null);
    setConfirmDeleteDocId(null);
    if (!res.ok) {
      props.onError({
        code: res.code,
        message: `确认永久删除「${doc.title}」失败：${res.message}`,
      });
      return;
    }
    props.onNotice(
      `已确认永久删除「${doc.title}」（${res.data.relPath}）并登记防复活墓碑。`,
    );
    await props.onChanged();
  };

  const isWarnTone = props.cardTone === "warn";
  const rowBg = isWarnTone ? "var(--sf-warn-soft)" : "var(--sf-surface)";
  const rowBorder = isWarnTone ? "var(--sf-warn-border)" : "var(--sf-border)";

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      {props.heading && (
        <strong style={{ fontSize: 13, color: "var(--sf-warn)" }}>
          {props.heading}
        </strong>
      )}
      <div
        className={props.maxHeight ? "sf-pane-scroll" : undefined}
        style={{
          display: "flex",
          flexDirection: "column",
          gap: 6,
          ...(props.maxHeight ? { maxHeight: props.maxHeight } : {}),
        }}
      >
        {props.missingDocs.map((doc) => {
          const isRestoring = busyKey === `restore:${doc.docId}`;
          const isDeleting = busyKey === `delete:${doc.docId}`;
          const isConfirming = confirmDeleteDocId === doc.docId;
          return (
            <div
              key={doc.docId}
              style={{
                padding: "8px 11px",
                borderRadius: 8,
                background: rowBg,
                border: `1px solid ${rowBorder}`,
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: 10,
                flexWrap: "wrap",
              }}
            >
              <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0, flex: 1 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <strong style={{ fontSize: 13 }}>{doc.title}</strong>
                  <Badge tone="neutral">v{doc.currentVersion}</Badge>
                  <Badge tone={doc.hasSnapshot ? "ok" : "warn"}>
                    {doc.hasSnapshot ? "有历史快照可还原" : "无快照"}
                  </Badge>
                </div>
                <div
                  className="sf-mono"
                  style={{ fontSize: 13, color: "var(--sf-ink-3)", wordBreak: "break-all" }}
                >
                  {doc.relPath}
                  {doc.missingSince
                    ? ` · 首次检测缺失：${formatIso(doc.missingSince, "datetime")}`
                    : ""}
                </div>
              </div>

              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", flexShrink: 0 }}>
                <button
                  type="button"
                  className="sf-btn sf-btn-primary"
                  style={{ fontSize: 13 }}
                  disabled={!doc.hasSnapshot || isRestoring || isDeleting}
                  onClick={() => void handleRestore(doc)}
                >
                  <BusyLabel busy={isRestoring} pending="还原中…">从快照一键还原</BusyLabel>
                </button>
                <InlineConfirmButton
                  label="确认永久删除（防复活）"
                  confirmLabel="确认写入墓碑并永久删除"
                  busyLabel="删除中…"
                  busy={isDeleting}
                  disabled={isRestoring || isDeleting}
                  confirming={isConfirming}
                  onConfirmingChange={(next) => setConfirmDeleteDocId(next ? doc.docId : null)}
                  onConfirm={() => handleConfirmDelete(doc)}
                  buttonStyle={{ fontSize: 13 }}
                />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
