/**
 * Redesigned `项目` (Projects) Main Console Page.
 *
 * Key product invariants:
 *  - `GoalBlock` uses `key={detail.project.key}` so switching projects NEVER leaks stale drafts or diffs.
 *  - Stream weights strictly state "仅作展示与进度汇总，不干涉后台调度"; unstarted streams/projects
 *    show honest `— 尚未启动` (never fake `0%`).
 *  - Live sessions show BOT binding (1-click switcher), write scopes, active disk evidence,
 *    scope-overlap warnings, segmented Timeline bar, and 1-click jump via `openSession`.
 *  - Unassigned sessions can be claimed in 1 click.
 *  - Persistent multi-session Rooms & versioned docs preview live inline.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  fetchSuperfish,
  type BotBriefDto,
  type DocContentDto,
  type DocRecordDto,
  type ProjectDetailDto,
  type ProjectSummaryDto,
  type RoomMessageDto,
  type SessionDto,
  type TimelineMeasureDto,
} from "../api.ts";
import { Badge, ErrorBanner, StatusDot } from "../components/Primitives.tsx";

const PROJECT_TYPE_LABELS: Readonly<Record<string, string>> = {
  code: "研发",
  content: "内容",
  ops: "运营",
  mixed: "综合",
};

function TimelineBar(props: { readonly metrics: TimelineMeasureDto }): ReactNode {
  const { parts, progress, totalLeaves } = props.metrics;
  const pct = Math.round(progress * 100);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <div
        style={{
          height: 7,
          borderRadius: 999,
          overflow: "hidden",
          display: "flex",
          background: "var(--sf-bg)",
          border: "1px solid var(--sf-border)",
        }}
      >
        {parts.done.fraction > 0 && (
          <div style={{ width: `${parts.done.fraction * 100}%`, background: "var(--sf-ok)" }} />
        )}
        {parts.active.fraction > 0 && (
          <div style={{ width: `${parts.active.fraction * 100}%`, background: "var(--sf-accent)" }} />
        )}
        {parts.blocked.fraction > 0 && (
          <div style={{ width: `${parts.blocked.fraction * 100}%`, background: "var(--sf-danger)" }} />
        )}
        {parts.pending.fraction > 0 && (
          <div style={{ width: `${parts.pending.fraction * 100}%`, background: "var(--sf-border-strong)" }} />
        )}
      </div>
      <div className="sf-num" style={{ display: "flex", gap: 10, fontSize: 11.5, color: "var(--sf-ink-3)", flexWrap: "wrap" }}>
        <span>总进度 {pct}%</span>
        <span>完成 {parts.done.leaves}/{totalLeaves}</span>
        {parts.active.leaves > 0 && <span style={{ color: "var(--sf-accent)" }}>进行中 {parts.active.leaves}</span>}
        {parts.blocked.leaves > 0 && <span style={{ color: "var(--sf-danger)" }}>阻塞 {parts.blocked.leaves}</span>}
      </div>
    </div>
  );
}

/**
 * Isolated GoalBlock mounted with `key={projectKey}` to guarantee zero cross-project draft bleed.
 */
function GoalBlock(props: {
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
  const [draftTitle, setDraftTitle] = useState<string>(
    props.goalDoc?.title ?? `${props.projectName} 目标`,
  );
  const [draftContent, setDraftContent] = useState<string>(props.goalDoc?.content ?? "");
  const [saving, setSaving] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  useEffect(() => {
    setSelectedDocId(props.goalDoc?.docId ?? "");
    setDraftTitle(props.goalDoc?.title ?? `${props.projectName} 目标`);
    setDraftContent(props.goalDoc?.content ?? "");
    setLoadedDoc(null);
    setShowDiff(false);
    setEditing(false);
  }, [props.goalDoc, props.projectName]);

  const loadVersionContent = useCallback(
    async (docId: string, diffMode: boolean) => {
      if (!docId) return;
      const idx = versions.findIndex((v) => v.docId === docId);
      const prevDoc = idx >= 0 && idx + 1 < versions.length ? versions[idx + 1] : null;
      const qs = diffMode && prevDoc ? `?compareTo=${encodeURIComponent(prevDoc.docId)}` : "";
      const res = await fetchSuperfish<DocContentDto>(`/docs/${encodeURIComponent(docId)}/content${qs}`);
      if (res.ok) setLoadedDoc(res.data);
    },
    [versions],
  );

  const handleVersionChange = (nextId: string): void => {
    setSelectedDocId(nextId);
    void loadVersionContent(nextId, showDiff);
  };

  const handleToggleDiff = (): void => {
    const next = !showDiff;
    setShowDiff(next);
    if (selectedDocId) void loadVersionContent(selectedDocId, next);
  };

  const handleSaveGoal = async (): Promise<void> => {
    if (!draftContent.trim()) return;
    setSaving(true);
    setFeedback(null);
    const res = await fetchSuperfish<DocRecordDto>(
      `/projects/${encodeURIComponent(props.projectKey)}/goal`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: draftTitle, content: draftContent }),
      },
    );
    setSaving(false);
    if (!res.ok) {
      setFeedback(`保存失败：${res.message}`);
      return;
    }
    setEditing(false);
    setFeedback(`已原子保存为 v${res.data.version}`);
    await props.onSaved();
  };

  const displayContent = loadedDoc ? loadedDoc.content : (props.goalDoc?.content ?? "");
  const displayVersion = loadedDoc ? loadedDoc.doc.version : props.goalDoc?.version;

  return (
    <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <strong style={{ fontSize: 14.5 }}>项目目标（Goal）</strong>
          {displayVersion !== undefined && <Badge tone="accent">v{displayVersion}</Badge>}
          {versions.length > 1 && (
            <span style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>共 {versions.length} 个历史版本</span>
          )}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          {versions.length > 1 && !editing && (
            <>
              <select
                aria-label="选择目标版本"
                className="sf-select"
                value={selectedDocId}
                onChange={(e) => handleVersionChange(e.target.value)}
              >
                {versions.map((v) => (
                  <option key={v.docId} value={v.docId}>
                    v{v.version} {v.status === "active" ? "（当前）" : "（历史）"}
                  </option>
                ))}
              </select>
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
            {editing ? "取消编辑" : props.goalDoc ? "更新目标" : "撰写目标"}
          </button>
        </div>
      </div>

      {feedback && (
        <div style={{ fontSize: 12.5, color: feedback.startsWith("保存失败") ? "var(--sf-danger)" : "var(--sf-ok)" }}>
          {feedback}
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
            rows={10}
            value={draftContent}
            onChange={(e) => setDraftContent(e.target.value)}
            placeholder="用 Markdown 描述本项目的核心目标、阶段验收与红线…"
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
              {saving ? "保存中…" : "保存为新版本"}
            </button>
          </div>
        </div>
      ) : !props.goalDoc ? (
        <div style={{ fontSize: 13, color: "var(--sf-ink-3)", padding: "8px 0" }}>
          该项目尚未建立目标文档。点击右上角「撰写目标」创建 v1 版本。
        </div>
      ) : showDiff && loadedDoc?.diff ? (
        <div
          style={{
            border: "1px solid var(--sf-border)",
            borderRadius: 8,
            overflow: "hidden",
            maxHeight: 360,
            overflowY: "auto",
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
        <pre className="sf-pre">{displayContent || "（文档内容为空）"}</pre>
      )}
    </section>
  );
}

export function ProjectsPage(props: {
  readonly openSession?: (sessionId: string) => void;
  readonly onOverviewChanged?: () => void;
}): ReactNode {
  const [projects, setProjects] = useState<readonly ProjectSummaryDto[]>([]);
  const [bots, setBots] = useState<readonly BotBriefDto[]>([]);
  const [unassigned, setUnassigned] = useState<readonly SessionDto[]>([]);
  const [selectedKey, setSelectedKey] = useState<string>("");
  const [detail, setDetail] = useState<ProjectDetailDto | null>(null);
  const [filterText, setFilterText] = useState<string>("");
  const [statusFilter, setStatusFilter] = useState<"all" | "active" | "paused">("all");
  const [loadingList, setLoadingList] = useState<boolean>(true);
  const [error, setError] = useState<{ readonly code: string; readonly message: string } | null>(null);

  // Create project form
  const [creatingProject, setCreatingProject] = useState<boolean>(false);
  const [newKey, setNewKey] = useState<string>("");
  const [newName, setNewName] = useState<string>("");
  const [newType, setNewType] = useState<"code" | "content" | "ops" | "mixed">("code");
  const [newRoot, setNewRoot] = useState<string>("");

  // Root path editor
  const [editingRoot, setEditingRoot] = useState<boolean>(false);
  const [rootDraft, setRootDraft] = useState<string>("");

  // Stream weight editor
  const [editingWeightId, setEditingWeightId] = useState<string | null>(null);
  const [weightDraft, setWeightDraft] = useState<string>("");

  // Rooms & doc preview
  const [selectedRoomId, setSelectedRoomId] = useState<string | null>(null);
  const [roomMessages, setRoomMessages] = useState<readonly RoomMessageDto[]>([]);
  const [newRoomName, setNewRoomName] = useState<string>("");
  const [newMsgBody, setNewMsgBody] = useState<string>("");
  const [newMsgKind, setNewMsgKind] = useState<"broadcast" | "handoff" | "decision">("broadcast");
  const [previewDoc, setPreviewDoc] = useState<DocContentDto | null>(null);

  const loadList = useCallback(async () => {
    setLoadingList(true);
    const [pRes, bRes, uRes] = await Promise.all([
      fetchSuperfish<readonly ProjectSummaryDto[]>("/projects"),
      fetchSuperfish<readonly BotBriefDto[]>("/bots/brief"),
      fetchSuperfish<readonly SessionDto[]>("/sessions?unassigned=1"),
    ]);
    if (!pRes.ok) {
      setError({ code: pRes.code, message: pRes.message });
      setLoadingList(false);
      return;
    }
    setError(null);
    setProjects(pRes.data);
    if (bRes.ok) setBots(bRes.data);
    if (uRes.ok) setUnassigned(uRes.data);
    setSelectedKey((prev) => {
      if (prev && pRes.data.some((p) => p.key === prev)) return prev;
      // Prefer a project with streams or goal doc, else first
      const preferred = pRes.data.find((p) => p.streamCount > 0 || p.docCount > 0) ?? pRes.data[0];
      return preferred?.key ?? "";
    });
    setLoadingList(false);
  }, []);

  const loadDetail = useCallback(async (key: string) => {
    if (!key) {
      setDetail(null);
      return;
    }
    const res = await fetchSuperfish<ProjectDetailDto>(`/projects/${encodeURIComponent(key)}`);
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setDetail(res.data);
    setRootDraft(res.data.project.rootPath ?? "");
    setEditingRoot(false);
    setPreviewDoc(null);
    if (res.data.rooms.length > 0) {
      setSelectedRoomId((prev) =>
        prev && res.data.rooms.some((r) => r.roomId === prev) ? prev : res.data.rooms[0]!.roomId,
      );
    } else {
      setSelectedRoomId(null);
      setRoomMessages([]);
    }
  }, []);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    if (selectedKey) void loadDetail(selectedKey);
  }, [selectedKey, loadDetail]);

  useEffect(() => {
    if (!selectedRoomId) {
      setRoomMessages([]);
      return;
    }
    void fetchSuperfish<readonly RoomMessageDto[]>(
      `/rooms/${encodeURIComponent(selectedRoomId)}/messages`,
    ).then((res) => {
      if (res.ok) setRoomMessages(res.data);
    });
  }, [selectedRoomId]);

  const filteredProjects = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    return projects.filter((p) => {
      if (statusFilter !== "all" && p.status !== statusFilter) return false;
      if (!q) return true;
      return p.name.toLowerCase().includes(q) || p.key.toLowerCase().includes(q);
    });
  }, [projects, filterText, statusFilter]);

  const handleCreateProject = async (): Promise<void> => {
    const res = await fetchSuperfish<ProjectSummaryDto>("/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        key: newKey.trim(),
        name: newName.trim(),
        type: newType,
        rootPath: newRoot.trim() || null,
      }),
    });
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setCreatingProject(false);
    setNewKey("");
    setNewName("");
    setNewRoot("");
    await loadList();
    setSelectedKey(res.data.key);
    props.onOverviewChanged?.();
  };

  const handleSaveRoot = async (): Promise<void> => {
    if (!detail) return;
    const res = await fetchSuperfish<ProjectSummaryDto>(
      `/projects/${encodeURIComponent(detail.project.key)}/root`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ rootPath: rootDraft.trim() || null }),
      },
    );
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setEditingRoot(false);
    await Promise.all([loadList(), loadDetail(detail.project.key)]);
  };

  const handleSaveWeight = async (streamId: string): Promise<void> => {
    if (!detail) return;
    const val = Number(weightDraft);
    if (!Number.isFinite(val)) return;
    const res = await fetchSuperfish(
      `/projects/${encodeURIComponent(detail.project.key)}/streams/${encodeURIComponent(streamId)}/weight`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ weight: val }),
      },
    );
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setEditingWeightId(null);
    await loadDetail(detail.project.key);
  };

  const handleClaimSession = async (sessionUid: string): Promise<void> => {
    if (!detail) return;
    const res = await fetchSuperfish(`/sessions/${encodeURIComponent(sessionUid)}/claim`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId: detail.project.projectId }),
    });
    if (res.ok) {
      await Promise.all([loadList(), loadDetail(detail.project.key)]);
      props.onOverviewChanged?.();
    }
  };

  const handleSwitchBot = async (sessionUid: string, botId: string): Promise<void> => {
    if (!detail) return;
    const res = await fetchSuperfish(`/sessions/${encodeURIComponent(sessionUid)}/bot`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ botId }),
    });
    if (res.ok) await loadDetail(detail.project.key);
  };

  const handleCreateRoom = async (): Promise<void> => {
    if (!detail || !newRoomName.trim()) return;
    const res = await fetchSuperfish<{ readonly roomId: string }>("/rooms", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId: detail.project.projectId, name: newRoomName.trim(), topic: "" }),
    });
    if (res.ok) {
      setNewRoomName("");
      await loadDetail(detail.project.key);
      setSelectedRoomId(res.data.roomId);
    }
  };

  const handlePostMessage = async (): Promise<void> => {
    if (!selectedRoomId || !newMsgBody.trim()) return;
    const res = await fetchSuperfish<RoomMessageDto>(
      `/rooms/${encodeURIComponent(selectedRoomId)}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ body: newMsgBody.trim(), kind: newMsgKind }),
      },
    );
    if (res.ok) {
      setNewMsgBody("");
      setRoomMessages((prev) => [...prev, res.data]);
    }
  };

  const handlePreviewDoc = async (docId: string): Promise<void> => {
    const res = await fetchSuperfish<DocContentDto>(`/docs/${encodeURIComponent(docId)}/content`);
    if (res.ok) setPreviewDoc(res.data);
  };

  const totalWeight = useMemo(
    () => (detail?.streams ?? []).reduce((acc, s) => acc + (s.progressWeight ?? 0), 0),
    [detail],
  );

  const presenceBySession = useMemo(() => {
    const m = new Map<string, ProjectDetailDto["presence"][number]>();
    for (const p of detail?.presence ?? []) m.set(p.sessionUid, p);
    return m;
  }, [detail]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      {error && <ErrorBanner code={error.code} message={error.message} onRetry={() => void loadList()} />}

      <div className="sf-split">
        {/* Left Project Rail */}
        <aside className="sf-card" style={{ padding: 12, display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <strong style={{ fontSize: 14 }}>项目列表 ({projects.length})</strong>
            <button
              type="button"
              className="sf-btn sf-btn-primary"
              onClick={() => setCreatingProject((v) => !v)}
            >
              {creatingProject ? "取消" : "+ 新建"}
            </button>
          </div>

          {creatingProject && (
            <div
              style={{
                padding: 10,
                borderRadius: 8,
                background: "var(--sf-bg)",
                border: "1px solid var(--sf-border)",
                display: "flex",
                flexDirection: "column",
                gap: 7,
              }}
            >
              <input
                className="sf-input"
                placeholder="标识 key（如 superfish-web）"
                value={newKey}
                onChange={(e) => setNewKey(e.target.value)}
              />
              <input
                className="sf-input"
                placeholder="项目名称"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
              />
              <select
                className="sf-select"
                value={newType}
                onChange={(e) => setNewType(e.target.value as "code" | "content" | "ops" | "mixed")}
              >
                <option value="code">研发项目 (code)</option>
                <option value="content">内容项目 (content)</option>
                <option value="ops">运营项目 (ops)</option>
                <option value="mixed">综合项目 (mixed)</option>
              </select>
              <input
                className="sf-input"
                placeholder="可选：绑定本地目录 root_path"
                value={newRoot}
                onChange={(e) => setNewRoot(e.target.value)}
              />
              <button
                type="button"
                className="sf-btn sf-btn-primary"
                disabled={!newKey.trim() || !newName.trim()}
                onClick={() => void handleCreateProject()}
              >
                创建项目
              </button>
            </div>
          )}

          <input
            className="sf-input"
            placeholder="筛选项目名称或 key…"
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
          />

          <div style={{ display: "flex", gap: 4 }}>
            {(["all", "active", "paused"] as const).map((st) => (
              <button
                key={st}
                type="button"
                className={`sf-btn ${statusFilter === st ? "sf-btn-primary" : ""}`}
                style={{ flex: 1, justifyContent: "center", padding: "4px 6px", fontSize: 12 }}
                onClick={() => setStatusFilter(st)}
              >
                {st === "all" ? "全部" : st === "active" ? "活跃" : "暂停"}
              </button>
            ))}
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 3, maxHeight: 520, overflowY: "auto" }}>
            {loadingList ? (
              <div style={{ padding: 12, color: "var(--sf-ink-3)", fontSize: 12.5 }}>加载项目中…</div>
            ) : filteredProjects.length === 0 ? (
              <div style={{ padding: 12, color: "var(--sf-ink-3)", fontSize: 12.5 }}>没有匹配的项目</div>
            ) : (
              filteredProjects.map((p) => {
                const active = p.key === selectedKey;
                return (
                  <button
                    key={p.projectId}
                    type="button"
                    className="sf-list-item"
                    data-active={active}
                    onClick={() => setSelectedKey(p.key)}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                      <span style={{ fontWeight: 600, fontSize: 13.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {p.name}
                      </span>
                      <Badge tone={p.activeSessionCount > 0 ? "ok" : "neutral"}>
                        {PROJECT_TYPE_LABELS[p.type] ?? p.type}
                      </Badge>
                    </div>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 11.5, color: "var(--sf-ink-3)" }}>
                      <span className="sf-mono">{p.key}</span>
                      <span className="sf-num">{p.progress.label}</span>
                    </div>
                  </button>
                );
              })
            )}
          </div>

          {unassigned.length > 0 && (
            <div
              style={{
                padding: "9px 11px",
                borderRadius: 8,
                background: "var(--sf-warn-soft)",
                border: "1px solid var(--sf-warn-border)",
                fontSize: 12,
                color: "var(--sf-warn)",
              }}
            >
              <strong>{unassigned.length} 条未归属会话</strong>等待在右侧认领到项目。
            </div>
          )}
        </aside>

        {/* Right Project Workspace Canvas */}
        <div style={{ display: "flex", flexDirection: "column", gap: 14, minWidth: 0 }}>
          {!detail ? (
            <div className="sf-card" style={{ color: "var(--sf-ink-3)" }}>
              请从左侧选择一个项目查看目标、流线、实时会话与协作广播室。
            </div>
          ) : (
            <>
              {/* Project Header & root_path binding */}
              <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12, flexWrap: "wrap" }}>
                  <div>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <h2 style={{ margin: 0, fontSize: 19, fontWeight: 700, letterSpacing: "-0.02em" }}>
                        {detail.project.name}
                      </h2>
                      <Badge tone="accent">{PROJECT_TYPE_LABELS[detail.project.type] ?? detail.project.type}</Badge>
                      <Badge tone={detail.project.progress.state === "done" ? "ok" : detail.project.progress.state === "in_progress" ? "accent" : "neutral"}>
                        {detail.project.progress.label}
                      </Badge>
                    </div>
                    <div className="sf-mono" style={{ color: "var(--sf-ink-3)", marginTop: 3 }}>
                      key: {detail.project.key} · id: {detail.project.projectId}
                    </div>
                  </div>
                </div>

                {/* root_path binding strip */}
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 10,
                    flexWrap: "wrap",
                    padding: "9px 12px",
                    borderRadius: 8,
                    background: "var(--sf-surface-subtle)",
                    border: "1px solid var(--sf-border)",
                  }}
                >
                  {editingRoot ? (
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flex: 1, flexWrap: "wrap" }}>
                      <input
                        className="sf-input sf-mono"
                        style={{ flex: 1, minWidth: 240 }}
                        value={rootDraft}
                        onChange={(e) => setRootDraft(e.target.value)}
                        placeholder="例如 I:/app/my-project（留空可解绑）"
                      />
                      <button type="button" className="sf-btn sf-btn-primary" onClick={() => void handleSaveRoot()}>
                        保存目录
                      </button>
                      <button type="button" className="sf-btn" onClick={() => setEditingRoot(false)}>
                        取消
                      </button>
                    </div>
                  ) : (
                    <>
                      <div style={{ fontSize: 12.5 }}>
                        <span style={{ color: "var(--sf-ink-2)", fontWeight: 500 }}>工作目录绑定：</span>
                        {detail.project.rootPath ? (
                          <span className="sf-mono" style={{ color: "var(--sf-ink)" }}>{detail.project.rootPath}</span>
                        ) : (
                          <span style={{ color: "var(--sf-ink-3)" }}>尚未绑定（绑定后该目录下的 DSH 会话将自动归属本项目）</span>
                        )}
                      </div>
                      <button type="button" className="sf-btn" onClick={() => setEditingRoot(true)}>
                        {detail.project.rootPath ? "修改目录" : "绑定目录"}
                      </button>
                    </>
                  )}
                </div>
              </section>

              {/* GoalBlock with key={detail.project.key} */}
              <GoalBlock
                key={detail.project.key}
                projectKey={detail.project.key}
                projectName={detail.project.name}
                goalDoc={detail.goalDoc}
                onSaved={async () => {
                  await Promise.all([loadList(), loadDetail(detail.project.key)]);
                }}
              />

              {/* Streams & Display-Only Progress Weights */}
              {detail.streams.length > 0 && (
                <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <strong style={{ fontSize: 14.5 }}>工作流线与展示权重</strong>
                    <span style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>
                      权重仅作展示与进度汇总，不干涉后台调度
                    </span>
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    {detail.streams.map((st) => {
                      const share =
                        totalWeight > 0 && st.progressWeight !== null
                          ? Math.round((st.progressWeight / totalWeight) * 100)
                          : null;
                      return (
                        <div
                          key={st.streamId}
                          style={{
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 10,
                            padding: "8px 11px",
                            borderRadius: 8,
                            background: "var(--sf-surface-subtle)",
                            border: "1px solid var(--sf-border)",
                            flexWrap: "wrap",
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                            <strong style={{ fontSize: 13 }}>{st.name}</strong>
                            <span className="sf-mono" style={{ color: "var(--sf-ink-3)" }}>{st.key}</span>
                            {st.status === "archived" && <Badge tone="neutral">已归档</Badge>}
                          </div>
                          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                            {editingWeightId === st.streamId ? (
                              <>
                                <input
                                  type="number"
                                  min={0}
                                  max={1000}
                                  className="sf-input sf-num"
                                  style={{ width: 84 }}
                                  value={weightDraft}
                                  onChange={(e) => setWeightDraft(e.target.value)}
                                />
                                <button
                                  type="button"
                                  className="sf-btn sf-btn-primary"
                                  onClick={() => void handleSaveWeight(st.streamId)}
                                >
                                  保存
                                </button>
                                <button type="button" className="sf-btn" onClick={() => setEditingWeightId(null)}>
                                  取消
                                </button>
                              </>
                            ) : (
                              <>
                                <Badge tone="accent">
                                  权重 {st.progressWeight ?? 0}{share !== null ? `（占比 ${share}%）` : ""}
                                </Badge>
                                <button
                                  type="button"
                                  className="sf-btn"
                                  onClick={() => {
                                    setEditingWeightId(st.streamId);
                                    setWeightDraft(String(st.progressWeight ?? 0));
                                  }}
                                >
                                  调权重
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}

              {/* Live Sessions, Presence, Scope Overlaps & Timeline Trees */}
              <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                  <strong style={{ fontSize: 14.5 }}>关联会话、存在感与时间线树</strong>
                  <Badge tone={detail.sessions.length > 0 ? "ok" : "neutral"}>
                    {detail.sessions.length} 条会话
                  </Badge>
                </div>

                {detail.scopeOverlaps.length > 0 && (
                  <div
                    role="alert"
                    style={{
                      padding: "10px 12px",
                      borderRadius: 8,
                      background: "var(--sf-warn-soft)",
                      border: "1px solid var(--sf-warn-border)",
                      color: "var(--sf-warn)",
                      fontSize: 12.5,
                    }}
                  >
                    <strong>检测到物理写域重叠：</strong>
                    {detail.scopeOverlaps.map((w, i) => (
                      <div key={i} style={{ marginTop: 2 }}>• {w.reason}</div>
                    ))}
                  </div>
                )}

                {detail.sessions.length === 0 ? (
                  <div style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
                    暂无已归属本项目的实时会话。在已绑定目录下新建 DSH 会话会自动归属，或在下方认领未归属会话。
                  </div>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                    {detail.sessions.map((s) => {
                      const pres = presenceBySession.get(s.sessionUid);
                      return (
                        <div
                          key={s.sessionUid}
                          style={{
                            padding: "12px 14px",
                            borderRadius: 9,
                            background: "var(--sf-surface-subtle)",
                            border: "1px solid var(--sf-border)",
                            display: "flex",
                            flexDirection: "column",
                            gap: 8,
                          }}
                        >
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                              <StatusDot tone={s.status === "active" ? "ok" : s.status === "idle" ? "warn" : "neutral"} />
                              <strong style={{ fontSize: 13.5 }}>{s.title || s.sessionId}</strong>
                              <Badge tone="neutral">{s.status}</Badge>
                            </div>
                            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                              <select
                                aria-label="切换会话 BOT"
                                className="sf-select"
                                style={{ fontSize: 12, padding: "4px 8px" }}
                                value={s.botId}
                                onChange={(e) => void handleSwitchBot(s.sessionUid, e.target.value)}
                              >
                                {bots.map((b) => (
                                  <option key={b.botId} value={b.botId}>
                                    BOT: {b.name}{b.isFlagship ? "（主脑）" : ""}
                                  </option>
                                ))}
                              </select>
                              {props.openSession && (
                                <button
                                  type="button"
                                  className="sf-btn"
                                  onClick={() => props.openSession!(s.sessionId)}
                                >
                                  打开原会话 →
                                </button>
                              )}
                            </div>
                          </div>

                          {s.timelineSummary && s.timelineSummary.totalLeaves > 0 && (
                            <TimelineBar metrics={s.timelineSummary} />
                          )}

                          {pres && (pres.writeScopes.length > 0 || pres.activeFiles.length > 0) && (
                            <div style={{ display: "flex", flexWrap: "wrap", gap: 6, fontSize: 12 }}>
                              {pres.writeScopes.map((sc) => (
                                <Badge key={sc} tone="accent">写域: {sc}</Badge>
                              ))}
                              {pres.activeFiles.slice(-4).map((f) => (
                                <Badge key={f} tone="neutral">已改: {f}</Badge>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {unassigned.length > 0 && (
                  <div style={{ borderTop: "1px solid var(--sf-border)", paddingTop: 10, display: "flex", flexDirection: "column", gap: 6 }}>
                    <div style={{ fontSize: 12.5, fontWeight: 600, color: "var(--sf-ink-2)" }}>
                      未归属会话（一键认领到「{detail.project.name}」）
                    </div>
                    {unassigned.map((u) => (
                      <div
                        key={u.sessionUid}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                          padding: "7px 10px",
                          borderRadius: 7,
                          background: "var(--sf-bg)",
                        }}
                      >
                        <div style={{ fontSize: 12.5 }}>
                          <strong>{u.title || u.sessionId}</strong>{" "}
                          <span style={{ color: "var(--sf-ink-3)" }}>· BOT {u.botName}</span>
                          {u.cwd && <span className="sf-mono" style={{ color: "var(--sf-ink-3)", marginLeft: 6 }}>{u.cwd}</span>}
                        </div>
                        <button
                          type="button"
                          className="sf-btn sf-btn-primary"
                          onClick={() => void handleClaimSession(u.sessionUid)}
                        >
                          认领到此项目
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {/* Rooms + Project Docs side-by-side */}
              <div className="sf-grid-2">
                {/* Persistent Rooms */}
                <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <strong style={{ fontSize: 14 }}>协作广播室（Rooms）</strong>
                    <Badge tone="neutral">{detail.rooms.length}</Badge>
                  </div>
                  <div style={{ display: "flex", gap: 6 }}>
                    <input
                      className="sf-input"
                      style={{ flex: 1 }}
                      placeholder="新建广播室名称（如 联调同步）"
                      value={newRoomName}
                      onChange={(e) => setNewRoomName(e.target.value)}
                    />
                    <button
                      type="button"
                      className="sf-btn"
                      disabled={!newRoomName.trim()}
                      onClick={() => void handleCreateRoom()}
                    >
                      新建
                    </button>
                  </div>

                  {detail.rooms.length > 0 && (
                    <>
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        {detail.rooms.map((r) => (
                          <button
                            key={r.roomId}
                            type="button"
                            className={`sf-btn ${selectedRoomId === r.roomId ? "sf-btn-primary" : ""}`}
                            onClick={() => setSelectedRoomId(r.roomId)}
                          >
                            #{r.name} ({r.messageCount})
                          </button>
                        ))}
                      </div>
                      <div
                        style={{
                          display: "flex",
                          flexDirection: "column",
                          gap: 6,
                          maxHeight: 200,
                          overflowY: "auto",
                          padding: 8,
                          borderRadius: 8,
                          background: "var(--sf-surface-subtle)",
                          border: "1px solid var(--sf-border)",
                        }}
                      >
                        {roomMessages.length === 0 ? (
                          <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>广播室暂无消息</div>
                        ) : (
                          roomMessages.map((m) => (
                            <div key={m.messageId} style={{ fontSize: 12.5, borderBottom: "1px solid var(--sf-border)", paddingBottom: 6 }}>
                              <div style={{ display: "flex", justifyContent: "space-between", color: "var(--sf-ink-3)", fontSize: 11.5 }}>
                                <span>
                                  <strong>{m.botName || m.actor}</strong> · {m.kind}
                                </span>
                                <span className="sf-mono">{m.createdAt.slice(11, 19)}</span>
                              </div>
                              <div style={{ marginTop: 2 }}>{m.body}</div>
                            </div>
                          ))
                        )}
                      </div>
                      <div style={{ display: "flex", gap: 6 }}>
                        <select
                          className="sf-select"
                          value={newMsgKind}
                          onChange={(e) => setNewMsgKind(e.target.value as "broadcast" | "handoff" | "decision")}
                        >
                          <option value="broadcast">广播</option>
                          <option value="handoff">交接</option>
                          <option value="decision">结论</option>
                        </select>
                        <input
                          className="sf-input"
                          style={{ flex: 1 }}
                          placeholder="发一条跨会话同步消息…"
                          value={newMsgBody}
                          onChange={(e) => setNewMsgBody(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && newMsgBody.trim()) void handlePostMessage();
                          }}
                        />
                        <button
                          type="button"
                          className="sf-btn sf-btn-primary"
                          disabled={!newMsgBody.trim()}
                          onClick={() => void handlePostMessage()}
                        >
                          发送
                        </button>
                      </div>
                    </>
                  )}
                </section>

                {/* Project Docs Preview */}
                <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <strong style={{ fontSize: 14 }}>项目与产物文档</strong>
                    <Badge tone="neutral">{detail.docs.length}</Badge>
                  </div>
                  {detail.docs.length === 0 ? (
                    <div style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>该项目暂无已登记文档</div>
                  ) : (
                    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      {detail.docs.map((d) => (
                        <button
                          key={d.docId}
                          type="button"
                          className="sf-list-item"
                          data-active={previewDoc?.doc.docId === d.docId}
                          onClick={() => void handlePreviewDoc(d.docId)}
                        >
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                            <span style={{ fontWeight: 550, fontSize: 13 }}>{d.title}</span>
                            <Badge tone="neutral">v{d.version}</Badge>
                          </div>
                          <span className="sf-mono" style={{ fontSize: 11.5, color: "var(--sf-ink-3)" }}>{d.path}</span>
                        </button>
                      ))}
                    </div>
                  )}
                  {previewDoc && (
                    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                      <div style={{ fontSize: 12, fontWeight: 600, color: "var(--sf-ink-2)" }}>
                        预览：{previewDoc.doc.title}（v{previewDoc.doc.version}）
                      </div>
                      <pre className="sf-pre" style={{ maxHeight: 200 }}>{previewDoc.content}</pre>
                    </div>
                  )}
                </section>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
