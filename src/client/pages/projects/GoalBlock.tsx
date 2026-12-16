import { BusyLabel } from "../../components/BusyLabel.tsx";
/**
 * Isolated GoalBlock (`src/client/pages/projects/GoalBlock.tsx`).
 * Mounted with `key={projectKey}` to guarantee zero cross-project draft bleed,
 * with request-sequence race protection and explicit error reporting.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { fetchSuperfish, jsonRequestInit, type DocContentDto, type DocRecordDto, type ProjectDetailDto } from "../../api.ts";
import { Badge } from "../../components/Primitives.tsx";
import { SfSelect, type SfSelectOption } from "../../components/SfSelect.tsx";
import { useRequestGuard } from "../../hooks/useRequestGuard.ts";

export function GoalBlock(props: {
  readonly projectKey: string;
  readonly projectName: string;
  readonly goalDoc: ProjectDetailDto["goalDoc"];
  readonly onSaved: () => Promise<void>;
}): ReactNode {
  const versions = props.goalDoc?.versions ?? [];
  const [selectedDocId, setSelectedDocId] = useState<string>(props.goalDoc?.docId ?? "");
  const [showDiff, setShowDiff] = useState<boolean>(false);
  const [loadedDoc, setLoadedDoc] = useState<DocContentDto | null>(null);
  const [editing, setEditing] = useState<boolean>(false);
  const [draftTitle, setDraftTitle] = useState<string>(props.goalDoc?.title ?? `${props.projectName} 目标`);
  const [draftContent, setDraftContent] = useState<string>(props.goalDoc?.content ?? "");
  const [saving, setSaving] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<{ readonly ok: boolean; readonly text: string } | null>(null);
  const versionGuard = useRequestGuard();

  useEffect(() => {
    versionGuard.invalidate();
    setSelectedDocId(props.goalDoc?.docId ?? "");
    setDraftTitle(props.goalDoc?.title ?? `${props.projectName} 目标`);
    setDraftContent(props.goalDoc?.content ?? "");
    setLoadedDoc(null);
    setShowDiff(false);
    setEditing(false);
  }, [props.goalDoc, props.projectName, versionGuard]);

  const loadVersionContent = useCallback(
    async (docId: string, diffMode: boolean) => {
      if (!docId) return;
      const req = versionGuard.next();
      const idx = versions.findIndex((v) => v.docId === docId);
      const prevDoc = idx >= 0 && idx + 1 < versions.length ? versions[idx + 1] : null;
      const qs = diffMode && prevDoc ? `?compareTo=${encodeURIComponent(prevDoc.docId)}` : "";
      const res = await fetchSuperfish<DocContentDto>(`/docs/${encodeURIComponent(docId)}/content${qs}`);
      if (!req.isCurrent()) return;
      if (!res.ok) {
        setFeedback({ ok: false, text: `读取目标版本失败：${res.message}` });
        return;
      }
      setLoadedDoc(res.data);
    },
    [versions, versionGuard],
  );

  const handleVersionChange = (nextId: string): void => {
    setSelectedDocId(nextId);
    setFeedback(null);
    void loadVersionContent(nextId, showDiff);
  };

  const handleToggleDiff = (): void => {
    const next = !showDiff;
    setShowDiff(next);
    setFeedback(null);
    if (selectedDocId) void loadVersionContent(selectedDocId, next);
  };

  const handleSaveGoal = async (): Promise<void> => {
    if (!draftContent.trim()) return;
    setSaving(true);
    setFeedback(null);
    const res = await fetchSuperfish<DocRecordDto>(
      `/projects/${encodeURIComponent(props.projectKey)}/goal`,
      jsonRequestInit({ title: draftTitle, content: draftContent }),
    );
    setSaving(false);
    if (!res.ok) {
      setFeedback({ ok: false, text: `保存失败：${res.message}` });
      return;
    }
    setEditing(false);
    setFeedback({ ok: true, text: `已原子保存为第 ${res.data.version} 版` });
    await props.onSaved();
  };

  const versionOptions: SfSelectOption[] = useMemo(
    () =>
      versions.map((v) => ({
        value: v.docId,
        label: `第 ${v.version} 版 ${v.status === "active" ? "（当前）" : "（历史）"}`,
      })),
    [versions],
  );

  const displayContent = loadedDoc ? loadedDoc.content : (props.goalDoc?.content ?? "");
  const displayVersion = loadedDoc ? loadedDoc.doc.version : props.goalDoc?.version;

  return (
    <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <strong style={{ fontSize: 18 }}>项目总目标说明</strong>
          {displayVersion !== undefined && <Badge tone="accent">v{displayVersion}</Badge>}
          {versions.length > 1 && (
            <span style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>共 {versions.length} 个版本</span>
          )}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          {versions.length > 1 && !editing && (
            <>
              <SfSelect
                ariaLabel="选择目标版本"
                value={selectedDocId}
                options={versionOptions}
                onChange={handleVersionChange}
                style={{ minWidth: 142 }}
              />
              <button
                type="button"
                className={`sf-btn ${showDiff ? "sf-btn-primary" : ""}`}
                onClick={handleToggleDiff}
              >
                {showDiff ? "退出对比" : "对比上一版"}
              </button>
            </>
          )}
          <button
            type="button"
            className="sf-btn"
            onClick={() => {
              setEditing((prev) => !prev);
              setFeedback(null);
            }}
          >
            {editing ? "取消编辑" : props.goalDoc ? "修订目标" : "撰写目标"}
          </button>
        </div>
      </div>

      {feedback && (
        <div role={feedback.ok ? "status" : "alert"} style={{ fontSize: 13, color: feedback.ok ? "var(--sf-ok)" : "var(--sf-danger)" }}>
          {feedback.text}
        </div>
      )}

      {editing ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <input
            type="text"
            className="sf-input"
            value={draftTitle}
            onChange={(e) => setDraftTitle(e.target.value)}
            placeholder="目标文档标题"
          />
          <textarea
            className="sf-textarea"
            rows={8}
            value={draftContent}
            onChange={(e) => setDraftContent(e.target.value)}
            placeholder="用自然语言描述本项目要达成的总目标、阶段边界与不可妥协红线…"
          />
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
            <button type="button" className="sf-btn" onClick={() => setEditing(false)}>
              取消
            </button>
            <button
              type="button"
              className="sf-btn sf-btn-primary"
              disabled={saving || !draftContent.trim()}
              onClick={() => void handleSaveGoal()}
            >
              <BusyLabel busy={saving} pending="保存中…">保存为新版本</BusyLabel>
            </button>
          </div>
        </div>
      ) : !props.goalDoc ? (
        <div style={{ fontSize: 13, color: "var(--sf-ink-3)", padding: "6px 0" }}>
          尚未撰写项目总目标。建议与项目经理 BOT 对齐后点击「撰写目标」定稿。
        </div>
      ) : showDiff && loadedDoc?.diff ? (
        <div
          className="sf-pane-scroll"
          style={{
            border: "1px solid var(--sf-border)",
            borderRadius: 8,
            maxHeight: 280,
            background: "var(--sf-surface-subtle)",
          }}
        >
          {loadedDoc.diff.map((line, i) => (
            <div
              key={i}
              className="sf-diff-line"
              style={{
                background:
                  line.kind === "add"
                    ? "var(--sf-ok-soft)"
                    : line.kind === "remove"
                      ? "var(--sf-danger-soft)"
                      : "transparent",
                color:
                  line.kind === "add"
                    ? "var(--sf-ok)"
                    : line.kind === "remove"
                      ? "var(--sf-danger)"
                      : "var(--sf-ink-2)",
              }}
            >
              {line.kind === "add" ? "+ " : line.kind === "remove" ? "- " : "  "}
              {line.text}
            </div>
          ))}
        </div>
      ) : (
        <pre className="sf-pre" style={{ maxHeight: 260 }}>{displayContent || "（文档内容为空）"}</pre>
      )}
    </section>
  );
}
