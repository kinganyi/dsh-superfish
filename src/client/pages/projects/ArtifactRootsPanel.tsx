/**
 * 「成果区目录」drawer tab — configuration ONLY for where KR delivery evidence may live.
 *
 * Default: every project session's own workspace (read-only list, no binding needed).
 * Optional: extra artifacts roots bound by the Owner (POST /projects/:key/roots purpose=artifacts).
 * KR proposals / definitions / deliveries are handled inline on ProjectsPage, never here.
 */
import { useState, type ReactNode } from "react";
import { addArtifactRoot, removeProjectRoot, type ProjectDetailDto } from "../../api.ts";
import { BusyLabel } from "../../components/BusyLabel.tsx";
import { Glyph } from "../../components/Icons.tsx";
import { Badge } from "../../components/Primitives.tsx";
import { artifactRootRows, defaultSessionWorkspaces } from "./artifactRootsView.ts";

export function ArtifactRootsPanel(props: {
  readonly projectKey: string;
  readonly detail: ProjectDetailDto;
  readonly onRefresh: () => Promise<void>;
  readonly onNotice: (message: string) => void;
  readonly onError: (error: { readonly code: string; readonly message: string }) => void;
}): ReactNode {
  const [path, setPath] = useState("");
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmRootId, setConfirmRootId] = useState<string | null>(null);

  const workspaces = defaultSessionWorkspaces(props.detail.sessions);
  const rows = artifactRootRows(props.detail.artifactRoots ?? [], props.detail.sessions);

  const handleAdd = async (): Promise<void> => {
    const trimmed = path.trim();
    if (!trimmed || busy !== null) return;
    setBusy("add");
    try {
      const res = await addArtifactRoot(props.projectKey, { path: trimmed, label: label.trim() || undefined });
      if (!res.ok) {
        props.onError({ code: res.code, message: res.message });
        return;
      }
      setPath("");
      setLabel("");
      props.onNotice(`已绑定成果区目录：${trimmed}`);
      await props.onRefresh();
    } catch (err) {
      props.onError({ code: "ROOT_BIND_FAILED", message: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(null);
    }
  };

  const handleRemove = async (rootId: string, rootPath: string): Promise<void> => {
    if (busy !== null) return;
    setBusy(`remove:${rootId}`);
    try {
      const res = await removeProjectRoot(props.projectKey, rootId);
      if (!res.ok) {
        props.onError({ code: res.code, message: res.message });
        return;
      }
      setConfirmRootId(null);
      props.onNotice(`已解除成果区绑定：${rootPath}（仅解除关联，不删除磁盘文件）`);
      await props.onRefresh();
    } catch (err) {
      props.onError({ code: "ROOT_UNBIND_FAILED", message: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <div className="sf-well" style={{ padding: "10px 12px", display: "flex", flexDirection: "column", gap: 7 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <Glyph name="folder" size={15} />
          <strong style={{ fontSize: 13 }}>默认成果区：本项目各会话自身的工作区</strong>
        </div>
        <div style={{ fontSize: 12.5, color: "var(--sf-ink-2)", lineHeight: 1.65 }}>
          默认使用本项目各会话自身的工作区，无需额外绑定即可在提交交付时引用这些工作区内的成果文件。
          路径证据会按 realpath 校验并记录 SHA-256，验收前重验，不复制文件。
        </div>
        {workspaces.length > 0 ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
            {workspaces.map((cwd) => (
              <div key={cwd} className="sf-mono" style={{ fontSize: 12, overflowWrap: "anywhere", color: "var(--sf-ink)" }}>
                {cwd}
              </div>
            ))}
          </div>
        ) : (
          <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>
            当前没有已绑定工作区的会话。新会话加入项目后，其工作区会自动成为可用成果区。
          </div>
        )}
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <div>
          <strong style={{ fontSize: 13 }}>额外成果区目录（可选）</strong>
          <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)", marginTop: 3, lineHeight: 1.6 }}>
            成果文件不在任何会话工作区内时，可额外绑定一个项目成果目录；解除绑定只解除关联，不删除磁盘文件。
          </div>
        </div>

        {rows.length === 0 ? (
          <div className="sf-logempty" style={{ padding: "8px 0", fontSize: 12.5 }}>
            尚未绑定额外成果区目录；默认工作区已可直接用于提交交付。
          </div>
        ) : (
          rows.map(({ root, sameAsSessionWorkspace }) => (
            <div
              key={root.rootId}
              className="sf-well"
              style={{
                padding: "8px 10px",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                flexWrap: "wrap",
              }}
            >
              <div style={{ minWidth: 0, flex: "1 1 220px" }}>
                <div style={{ fontSize: 13, fontWeight: 600, display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                  <span style={{ overflowWrap: "anywhere" }}>{root.label || root.path}</span>
                  <Badge tone="accent">成果区</Badge>
                  {sameAsSessionWorkspace && <Badge tone="neutral">同会话工作区</Badge>}
                </div>
                <div className="sf-mono" style={{ fontSize: 12, color: "var(--sf-ink-2)", overflowWrap: "anywhere", marginTop: 2 }}>
                  {root.path}
                </div>
              </div>
              <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                {confirmRootId === root.rootId ? (
                  <>
                    <button
                      type="button"
                      className="sf-btn sf-btn-danger sf-btn-sm"
                      disabled={busy !== null}
                      onClick={() => void handleRemove(root.rootId, root.path)}
                    >
                      <BusyLabel busy={busy === `remove:${root.rootId}`} pending="解除中…">确认解除</BusyLabel>
                    </button>
                    <button
                      type="button"
                      className="sf-btn sf-btn-sm"
                      disabled={busy === `remove:${root.rootId}`}
                      onClick={() => setConfirmRootId(null)}
                    >
                      取消
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="sf-btn sf-btn-sm"
                    disabled={busy !== null}
                    onClick={() => setConfirmRootId(root.rootId)}
                  >
                    解除绑定
                  </button>
                )}
              </div>
            </div>
          ))
        )}

        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center", marginTop: 2 }}>
          <input
            className="sf-input"
            style={{ flex: "2 1 240px", minWidth: 180 }}
            placeholder="额外成果区目录的绝对路径（如 D:\\work\\artifacts）"
            aria-label="额外成果区目录路径"
            value={path}
            disabled={busy !== null}
            onChange={(e) => setPath(e.target.value)}
          />
          <input
            className="sf-input"
            style={{ flex: "1 1 130px", minWidth: 110 }}
            placeholder="标签（可选）"
            aria-label="成果区目录标签"
            value={label}
            disabled={busy !== null}
            onChange={(e) => setLabel(e.target.value)}
          />
          <button
            type="button"
            className="sf-btn sf-btn-primary sf-btn-sm"
            disabled={!path.trim() || busy !== null}
            onClick={() => void handleAdd()}
          >
            <Glyph name="folder" size={14} />
            <BusyLabel busy={busy === "add"} pending="绑定中…">绑定成果区目录</BusyLabel>
          </button>
        </div>
      </div>
    </div>
  );
}
