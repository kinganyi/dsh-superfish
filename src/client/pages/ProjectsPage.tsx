/**
 * SuperFish v2.2 `项目` (Projects Governance & Steering) Console Page.
 *
 * Product & Architecture Craft:
 *  - Projects & Streams sit above DSH workspaces/folders; supports Multi-Directory bindings
 *    (project-level or stream-level, manageable by Owner or policy-authorized BOTs).
 *  - Zero native `<select>` (100% custom theme-aware `<SfSelect>`).
 *  - Zero raw machine IDs (`prj_...`, `key`, `root_path`) exposed in primary UI.
 *  - One-Screen Viewport-Bounded Shell (`.sf-pane-scroll`) with 3 crisp sub-tabs:
 *      1. `推进小组 & 提问` — Shared Steering Group (Owner + PM BOT + Team Leaders)
 *         + Right-hand「现场提问聚合栏」with blocking Human Required cards & folded Leader audit.
 *      2. `工作线与进度` — Two-level weighted Timeline rollup per Stream, Team Leader assignment,
 *         PM Patrol Report, active sessions + write-scope overlap alerts + claim unassigned sessions.
 *      3. `目标、关键成果与文档` — Structured Key Results (KR), `key={projectKey}` GoalBlock with diff,
 *         Multi-Directory root manager & Project Docs preview.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  fetchSuperfish,
  type BotBriefDto,
  type DocContentDto,
  type DocRecordDto,
  type HonestProgressDto,
  type ProjectDetailDto,
  type ProjectKeyResultDto,
  type ProjectPatrolReportDto,
  type ProjectSummaryDto,
  type QuestionTicketDto,
  type RoomMessageDto,
  type SessionDto,
  type TimelineMeasureDto,
} from "../api.ts";
import { Badge, ErrorBanner, StatusDot } from "../components/Primitives.tsx";
import { SfSelect, type SfSelectOption } from "../components/SfSelect.tsx";
import { KR_STATUS_META, PROJECT_TYPE_ZH, TICKET_STATUS_META } from "../i18n-labels.ts";

type ProjectSubTab = "steering" | "streams" | "goals";

const PROJECT_TYPE_OPTIONS: readonly SfSelectOption<"code" | "content" | "ops" | "mixed">[] = [
  { value: "code", label: "软件研发", hint: "代码仓库、工程与发布交付" },
  { value: "content", label: "内容创作", hint: "视频、漫剧、课程与文章系列" },
  { value: "ops", label: "运营推进", hint: "增长、发布、复盘与协作事项" },
  { value: "mixed", label: "综合项目", hint: "跨研发、设计与内容的多线协作" },
];

const MSG_KIND_OPTIONS: readonly SfSelectOption<"broadcast" | "decision" | "handoff" | "status">[] = [
  { value: "broadcast", label: "推进讨论" },
  { value: "decision", label: "目标/权重拍板" },
  { value: "handoff", label: "跨组交接" },
  { value: "status", label: "进度同步" },
];

const MSG_KIND_LABEL: Readonly<Record<string, { readonly label: string; readonly tone: "neutral" | "accent" | "ok" | "warn" }>> = {
  broadcast: { label: "讨论", tone: "neutral" },
  decision: { label: "拍板", tone: "accent" },
  handoff: { label: "交接", tone: "warn" },
  status: { label: "进度", tone: "ok" },
};

const KR_STATUS_OPTIONS: readonly SfSelectOption<"pending" | "in_progress" | "at_risk" | "achieved">[] = [
  { value: "pending", label: "未启动" },
  { value: "in_progress", label: "推进中" },
  { value: "at_risk", label: "有风险" },
  { value: "achieved", label: "已达成" },
];

function HonestProgressBar(props: { readonly progress: HonestProgressDto; readonly compact?: boolean }): ReactNode {
  const { progress } = props;
  const pct = progress.fraction === null ? 0 : Math.round(progress.fraction * 100);
  const donePct = progress.totalLeaves > 0 ? (progress.doneLeaves / progress.totalLeaves) * 100 : 0;
  const activePct = progress.totalLeaves > 0 ? (progress.activeLeaves / progress.totalLeaves) * 100 : 0;
  const blockedPct = progress.totalLeaves > 0 ? (progress.blockedLeaves / progress.totalLeaves) * 100 : 0;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <div
        style={{
          height: props.compact ? 6 : 7,
          borderRadius: 999,
          overflow: "hidden",
          display: "flex",
          background: "var(--sf-bg)",
          border: "1px solid var(--sf-border)",
        }}
      >
        {progress.state !== "not_started" && (
          <>
            {donePct > 0 && <div style={{ width: `${donePct}%`, background: "var(--sf-ok)" }} />}
            {activePct > 0 && <div style={{ width: `${activePct}%`, background: "var(--sf-accent)" }} />}
            {blockedPct > 0 && <div style={{ width: `${blockedPct}%`, background: "var(--sf-danger)" }} />}
            {donePct === 0 && activePct === 0 && blockedPct === 0 && pct > 0 && (
              <div style={{ width: `${pct}%`, background: "var(--sf-ok)" }} />
            )}
          </>
        )}
      </div>
      {!props.compact && (
        <div className="sf-num" style={{ display: "flex", gap: 10, fontSize: 11.5, color: "var(--sf-ink-3)", flexWrap: "wrap" }}>
          <span>{progress.label}</span>
          {progress.totalLeaves > 0 && (
            <span>完成 {progress.doneLeaves}/{progress.totalLeaves}</span>
          )}
          {progress.activeLeaves > 0 && <span style={{ color: "var(--sf-accent)" }}>进行中 {progress.activeLeaves}</span>}
          {progress.blockedLeaves > 0 && <span style={{ color: "var(--sf-danger)" }}>阻塞 {progress.blockedLeaves}</span>}
        </div>
      )}
    </div>
  );
}

function TimelineBar(props: { readonly metrics: TimelineMeasureDto }): ReactNode {
  const { parts, progress, totalLeaves } = props.metrics;
  const pct = Math.round(progress * 100);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <div
        style={{
          height: 6,
          borderRadius: 999,
          overflow: "hidden",
          display: "flex",
          background: "var(--sf-bg)",
          border: "1px solid var(--sf-border)",
        }}
      >
        {parts.done.fraction > 0 && <div style={{ width: `${parts.done.fraction * 100}%`, background: "var(--sf-ok)" }} />}
        {parts.active.fraction > 0 && <div style={{ width: `${parts.active.fraction * 100}%`, background: "var(--sf-accent)" }} />}
        {parts.blocked.fraction > 0 && <div style={{ width: `${parts.blocked.fraction * 100}%`, background: "var(--sf-danger)" }} />}
      </div>
      <div className="sf-num" style={{ display: "flex", gap: 10, fontSize: 11.5, color: "var(--sf-ink-3)", flexWrap: "wrap" }}>
        <span>进度 {pct}%</span>
        <span>完成 {parts.done.leaves}/{totalLeaves}</span>
        {parts.active.leaves > 0 && <span style={{ color: "var(--sf-accent)" }}>进行中 {parts.active.leaves}</span>}
        {parts.blocked.leaves > 0 && <span style={{ color: "var(--sf-danger)" }}>阻塞 {parts.blocked.leaves}</span>}
      </div>
    </div>
  );
}

/**
 * Interactive Question Answer Card — lets Owner answer an escalated/blocking execution BOT question
 * directly from the Project Steering Group sidebar, physically unblocking the DSH session!
 */
function QuestionTicketCard(props: {
  readonly ticket: QuestionTicketDto;
  readonly onAnswered: () => Promise<void>;
  readonly onError: (err: { readonly code: string; readonly message: string }) => void;
}): ReactNode {
  const { ticket } = props;
  const isHumanRequired = ticket.status === "awaiting_human";
  const isOpen = ticket.status === "awaiting_human" || ticket.status === "routed_to_leader" || ticket.status === "escalated_to_pm";
  const [expandedAnswer, setExpandedAnswer] = useState<boolean>(isHumanRequired);
  const [selectedMap, setSelectedMap] = useState<Record<string, string[]>>({});
  const [customMap, setCustomMap] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState<boolean>(false);

  const toggleOption = (qId: string, label: string, multi?: boolean): void => {
    setSelectedMap((prev) => {
      const cur = prev[qId] ?? [];
      if (multi) {
        return { ...prev, [qId]: cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label] };
      }
      return { ...prev, [qId]: cur.includes(label) ? [] : [label] };
    });
  };

  const handleSubmit = async (): Promise<void> => {
    const answers = ticket.questions.map((q) => ({
      id: q.id,
      selected: selectedMap[q.id] ?? [],
      custom: (customMap[q.id] ?? "").trim() || undefined,
    }));
    const hasAny = answers.some((a) => a.selected.length > 0 || (a.custom && a.custom.length > 0));
    if (!hasAny) return;
    setSubmitting(true);
    const res = await fetchSuperfish(`/questions/${encodeURIComponent(ticket.ticketId)}/answer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ actorKind: "human", answers }),
    });
    setSubmitting(false);
    if (!res.ok) {
      props.onError({ code: res.code, message: res.message });
      return;
    }
    await props.onAnswered();
  };

  const statusMeta = TICKET_STATUS_META[ticket.status] ?? { label: ticket.status, tone: "neutral" as const };

  return (
    <div
      style={{
        padding: "11px 12px",
        borderRadius: 9,
        background: isHumanRequired ? "var(--sf-danger-soft)" : "var(--sf-surface-subtle)",
        border: `1px solid ${isHumanRequired ? "var(--sf-danger-border)" : "var(--sf-border)"}`,
        display: "flex",
        flexDirection: "column",
        gap: 8,
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <Badge tone={statusMeta.tone}>{statusMeta.label}</Badge>
          {ticket.streamName && <Badge tone="neutral">{ticket.streamName}</Badge>}
        </div>
        <span style={{ fontSize: 11.5, color: "var(--sf-ink-3)" }}>
          提问者：{ticket.sourceBotName ?? "执行成员"}
          {ticket.leaderBotName ? ` → ${ticket.leaderBotName}` : ""}
        </span>
      </div>

      {ticket.leaderContext && (
        <div style={{ fontSize: 12.5, color: "var(--sf-ink)", background: "var(--sf-surface)", padding: "7px 9px", borderRadius: 7, border: "1px solid var(--sf-border)" }}>
          <strong style={{ fontSize: 12, color: "var(--sf-ink-2)" }}>负责人背景说明：</strong>
          <div>{ticket.leaderContext}</div>
          {ticket.recommendation && (
            <div style={{ marginTop: 4, color: "var(--sf-accent)" }}>建议方案：{ticket.recommendation}</div>
          )}
        </div>
      )}

      {ticket.questions.map((q) => {
        const picked = selectedMap[q.id] ?? [];
        return (
          <div key={q.id} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: "var(--sf-ink)" }}>
              {q.header ? `【${q.header}】` : ""}
              {q.question}
            </div>
            {isOpen && expandedAnswer && (
              <>
                {q.options && q.options.length > 0 && (
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    {q.options.map((opt) => {
                      const active = picked.includes(opt.label);
                      return (
                        <button
                          key={opt.label}
                          type="button"
                          className={`sf-btn ${active ? "sf-btn-primary" : ""}`}
                          style={{ fontSize: 12 }}
                          onClick={() => toggleOption(q.id, opt.label, q.multiSelect)}
                          title={opt.description}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                )}
                <input
                  className="sf-input"
                  placeholder="输入您的答复或补充要求…"
                  value={customMap[q.id] ?? ""}
                  onChange={(e) => setCustomMap((prev) => ({ ...prev, [q.id]: e.target.value }))}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void handleSubmit();
                  }}
                />
              </>
            )}
          </div>
        );
      })}

      {isOpen ? (
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
          {!isHumanRequired && (
            <button type="button" className="sf-btn" onClick={() => setExpandedAnswer((v) => !v)}>
              {expandedAnswer ? "收起" : "由我直接代答"}
            </button>
          )}
          {expandedAnswer && (
            <button
              type="button"
              className="sf-btn sf-btn-primary"
              disabled={submitting}
              onClick={() => void handleSubmit()}
            >
              {submitting ? "提交中…" : "提交答复并恢复执行"}
            </button>
          )}
        </div>
      ) : (
        ticket.answers && ticket.answers.length > 0 && (
          <div style={{ fontSize: 12, color: "var(--sf-ok)", background: "var(--sf-ok-soft)", padding: "6px 9px", borderRadius: 6 }}>
            已由 {ticket.handledByKind === "human" ? "您（所有者）" : (ticket.leaderBotName ?? "负责人")} 答复：
            {ticket.answers.map((a) => [...a.selected, ...(a.custom ? [a.custom] : [])].join(" / ")).filter(Boolean).join("；")}
          </div>
        )
      )}
    </div>
  );
}

/**
 * Isolated GoalBlock mounted with `key={projectKey}` to guarantee zero cross-project draft bleed.
 * Uses `<SfSelect>` for version selector (zero native `<select>`!).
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
  const [draftTitle, setDraftTitle] = useState<string>(props.goalDoc?.title ?? `${props.projectName} 目标`);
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
    setFeedback(`已原子保存为第 ${res.data.version} 版`);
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
          <strong style={{ fontSize: 14 }}>项目总目标说明</strong>
          {displayVersion !== undefined && <Badge tone="accent">v{displayVersion}</Badge>}
          {versions.length > 1 && (
            <span style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>共 {versions.length} 个版本</span>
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
              {saving ? "保存中…" : "保存为新版本"}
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

export function ProjectsPage(props: {
  readonly openSession?: (sessionId: string) => void;
  readonly onOverviewChanged?: () => void;
}): ReactNode {
  const [projects, setProjects] = useState<readonly ProjectSummaryDto[]>([]);
  const [bots, setBots] = useState<readonly BotBriefDto[]>([]);
  const [unassigned, setUnassigned] = useState<readonly SessionDto[]>([]);
  const [selectedKey, setSelectedKey] = useState<string>("");
  const [detail, setDetail] = useState<ProjectDetailDto | null>(null);
  const [subTab, setSubTab] = useState<ProjectSubTab>("steering");
  const [filterText, setFilterText] = useState<string>("");
  const [statusFilter, setStatusFilter] = useState<"all" | "active" | "paused">("all");
  const [loadingList, setLoadingList] = useState<boolean>(true);
  const [error, setError] = useState<{ readonly code: string; readonly message: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Clean project creation form (ZERO key or root_path jargon!)
  const [creatingProject, setCreatingProject] = useState<boolean>(false);
  const [newName, setNewName] = useState<string>("");
  const [newType, setNewType] = useState<"code" | "content" | "ops" | "mixed">("code");
  const [newPmBotId, setNewPmBotId] = useState<string>("");

  // Multi-directory root binding
  const [addingRoot, setAddingRoot] = useState<boolean>(false);
  const [rootPathDraft, setRootPathDraft] = useState<string>("");
  const [rootLabelDraft, setRootLabelDraft] = useState<string>("");
  const [rootStreamDraft, setRootStreamDraft] = useState<string>("");

  // Stream creation & weight editing
  const [creatingStream, setCreatingStream] = useState<boolean>(false);
  const [streamNameDraft, setStreamNameDraft] = useState<string>("");
  const [streamDescDraft, setStreamDescDraft] = useState<string>("");
  const [streamLeaderDraft, setStreamLeaderDraft] = useState<string>("");
  const [streamWeightDraft, setStreamWeightDraft] = useState<string>("50");
  const [editingWeightId, setEditingWeightId] = useState<string | null>(null);
  const [weightDraft, setWeightDraft] = useState<string>("");
  const [claimStreamId, setClaimStreamId] = useState<string>("");

  // PM Patrol report
  const [patrolReport, setPatrolReport] = useState<ProjectPatrolReportDto | null>(null);

  // Steering Group & Question sidebar
  const [selectedRoomId, setSelectedRoomId] = useState<string | null>(null);
  const [roomMessages, setRoomMessages] = useState<readonly RoomMessageDto[]>([]);
  const [newMsgBody, setNewMsgBody] = useState<string>("");
  const [newMsgKind, setNewMsgKind] = useState<"broadcast" | "decision" | "handoff" | "status">("broadcast");
  const [showLeaderAudit, setShowLeaderAudit] = useState<boolean>(false);

  // Key Results & Docs
  const [addingKr, setAddingKr] = useState<boolean>(false);
  const [krTitleDraft, setKrTitleDraft] = useState<string>("");
  const [krAcceptDraft, setKrAcceptDraft] = useState<string>("");
  const [krStreamDraft, setKrStreamDraft] = useState<string>("");
  const [krOwnerDraft, setKrOwnerDraft] = useState<string>("");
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
      const preferred =
        pRes.data.find((p) => p.openHumanQuestions > 0)
        ?? pRes.data.find((p) => p.streamCount > 0 || p.docCount > 0)
        ?? pRes.data[0];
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
    setAddingRoot(false);
    setPatrolReport(null);
    setPreviewDoc(null);
    const preferredRoom = res.data.steeringRoom ?? res.data.rooms[0] ?? null;
    if (preferredRoom) {
      setSelectedRoomId((prev) =>
        prev && res.data.rooms.some((r) => r.roomId === prev) ? prev : preferredRoom.roomId,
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

  const botSelectOptions: SfSelectOption[] = useMemo(
    () => [
      { value: "", label: "暂不指定" },
      ...bots.map((b) => ({
        value: b.botId,
        label: b.isFlagship ? `${b.name}（默认主脑）` : b.name,
      })),
    ],
    [bots],
  );

  const streamSelectOptions: SfSelectOption[] = useMemo(
    () => [
      { value: "", label: "整个项目共用" },
      ...(detail?.streams ?? []).map((s) => ({
        value: s.streamId,
        label: s.name,
        hint: s.leaderBotName ? `负责人：${s.leaderBotName}` : "未指派负责人",
      })),
    ],
    [detail?.streams],
  );

  const filteredProjects = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    return projects.filter((p) => {
      if (statusFilter !== "all" && p.status !== statusFilter) return false;
      if (!q) return true;
      return p.name.toLowerCase().includes(q);
    });
  }, [projects, filterText, statusFilter]);

  const handleCreateProject = async (): Promise<void> => {
    if (!newName.trim()) return;
    const res = await fetchSuperfish<ProjectSummaryDto>("/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: newName.trim(),
        type: newType,
        defaultBotId: newPmBotId || null,
      }),
    });
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setCreatingProject(false);
    setNewName("");
    setNewPmBotId("");
    setNotice(`已创建项目「${res.data.name}」，并自动建立「项目推进小组」`);
    await loadList();
    setSelectedKey(res.data.key);
    props.onOverviewChanged?.();
  };

  const handleUpdateGovernance = async (patch: {
    readonly defaultBotId?: string | null;
    readonly leaderQuestionIntercept?: boolean;
  }): Promise<void> => {
    if (!detail) return;
    const res = await fetchSuperfish<ProjectSummaryDto>(
      `/projects/${encodeURIComponent(detail.project.key)}/governance`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(patch),
      },
    );
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    await Promise.all([loadList(), loadDetail(detail.project.key)]);
  };

  const handleAddRoot = async (): Promise<void> => {
    if (!detail || !rootPathDraft.trim()) return;
    const res = await fetchSuperfish(
      `/projects/${encodeURIComponent(detail.project.key)}/roots`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          path: rootPathDraft.trim(),
          label: rootLabelDraft.trim(),
          streamId: rootStreamDraft || null,
        }),
      },
    );
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setRootPathDraft("");
    setRootLabelDraft("");
    setRootStreamDraft("");
    setAddingRoot(false);
    setNotice("已关联新的本地工作目录，该目录下的 DSH 会话将自动归属本项目");
    await Promise.all([loadList(), loadDetail(detail.project.key)]);
  };

  const handleRemoveRoot = async (rootId: string): Promise<void> => {
    if (!detail) return;
    const res = await fetchSuperfish(
      `/projects/${encodeURIComponent(detail.project.key)}/roots/${encodeURIComponent(rootId)}`,
      { method: "DELETE" },
    );
    if (res.ok) await Promise.all([loadList(), loadDetail(detail.project.key)]);
  };

  const handleCreateStream = async (): Promise<void> => {
    if (!detail || !streamNameDraft.trim()) return;
    const res = await fetchSuperfish(
      `/projects/${encodeURIComponent(detail.project.key)}/streams`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: streamNameDraft.trim(),
          description: streamDescDraft.trim(),
          leaderBotId: streamLeaderDraft || null,
          weight: Number(streamWeightDraft) || 50,
        }),
      },
    );
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setCreatingStream(false);
    setStreamNameDraft("");
    setStreamDescDraft("");
    setStreamLeaderDraft("");
    setNotice("已新建工作线");
    await Promise.all([loadList(), loadDetail(detail.project.key)]);
  };

  const handleAssignStreamLeader = async (streamId: string, leaderBotId: string): Promise<void> => {
    if (!detail) return;
    const res = await fetchSuperfish(
      `/projects/${encodeURIComponent(detail.project.key)}/streams/${encodeURIComponent(streamId)}/leader`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ leaderBotId: leaderBotId || null }),
      },
    );
    if (res.ok) await loadDetail(detail.project.key);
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
    await Promise.all([loadList(), loadDetail(detail.project.key)]);
  };

  const handleRunPatrol = async (): Promise<void> => {
    if (!detail) return;
    const res = await fetchSuperfish<ProjectPatrolReportDto>(
      `/projects/${encodeURIComponent(detail.project.key)}/patrol`,
    );
    if (res.ok) setPatrolReport(res.data);
  };

  const handleClaimSession = async (sessionUid: string): Promise<void> => {
    if (!detail) return;
    const res = await fetchSuperfish(`/sessions/${encodeURIComponent(sessionUid)}/claim`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId: detail.project.projectId, streamId: claimStreamId || null }),
    });
    if (res.ok) {
      await Promise.all([loadList(), loadDetail(detail.project.key)]);
      props.onOverviewChanged?.();
    }
  };

  const handleSwitchBot = async (sessionUid: string, botId: string): Promise<void> => {
    if (!detail || !botId) return;
    const res = await fetchSuperfish(`/sessions/${encodeURIComponent(sessionUid)}/bot`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ botId }),
    });
    if (res.ok) await loadDetail(detail.project.key);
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

  const handleSaveKr = async (): Promise<void> => {
    if (!detail || !krTitleDraft.trim()) return;
    const res = await fetchSuperfish<ProjectKeyResultDto>(
      `/projects/${encodeURIComponent(detail.project.key)}/key-results`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: krTitleDraft.trim(),
          acceptance: krAcceptDraft.trim(),
          streamId: krStreamDraft || null,
          ownerBotId: krOwnerDraft || null,
          status: "in_progress",
        }),
      },
    );
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setKrTitleDraft("");
    setKrAcceptDraft("");
    setKrStreamDraft("");
    setKrOwnerDraft("");
    setAddingKr(false);
    await Promise.all([loadList(), loadDetail(detail.project.key)]);
  };

  const handleUpdateKrStatus = async (kr: ProjectKeyResultDto, status: ProjectKeyResultDto["status"]): Promise<void> => {
    if (!detail) return;
    const progressPct = status === "achieved" ? 100 : status === "pending" ? 0 : Math.max(kr.progressPct, 30);
    const res = await fetchSuperfish(
      `/projects/${encodeURIComponent(detail.project.key)}/key-results`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          krId: kr.krId,
          title: kr.title,
          acceptance: kr.acceptance,
          streamId: kr.streamId,
          ownerBotId: kr.ownerBotId,
          status,
          progressPct,
        }),
      },
    );
    if (res.ok) await loadDetail(detail.project.key);
  };

  const handleDeleteKr = async (krId: string): Promise<void> => {
    if (!detail) return;
    const res = await fetchSuperfish(`/key-results/${encodeURIComponent(krId)}`, { method: "DELETE" });
    if (res.ok) await Promise.all([loadList(), loadDetail(detail.project.key)]);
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

  const ticketBuckets = useMemo(() => {
    const all = detail?.questionTickets ?? [];
    return {
      awaitingHuman: all.filter((t) => t.status === "awaiting_human"),
      activeLeader: all.filter((t) => t.status === "routed_to_leader" || t.status === "escalated_to_pm"),
      handled: all.filter((t) => t.status === "answered"),
    };
  }, [detail?.questionTickets]);

  const roomOptions: SfSelectOption[] = useMemo(
    () => (detail?.rooms ?? []).map((r) => ({ value: r.roomId, label: r.name })),
    [detail?.rooms],
  );

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      {error && <ErrorBanner code={error.code} message={error.message} onRetry={() => void loadList()} />}
      {notice && (
        <div
          style={{
            padding: "8px 12px",
            borderRadius: 8,
            background: "var(--sf-ok-soft)",
            border: "1px solid var(--sf-ok-border)",
            color: "var(--sf-ok)",
            fontSize: 12.5,
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          <span>{notice}</span>
          <button type="button" className="sf-btn" onClick={() => setNotice(null)}>关闭</button>
        </div>
      )}

      <div className="sf-split">
        {/* Left Project Rail (Viewport-Bounded) */}
        <aside
          className="sf-card"
          style={{
            padding: 12,
            display: "flex",
            flexDirection: "column",
            gap: 10,
            maxHeight: "calc(100vh - 104px)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <strong style={{ fontSize: 14 }}>全部项目 ({projects.length})</strong>
            <button
              type="button"
              className="sf-btn sf-btn-primary"
              onClick={() => setCreatingProject((v) => !v)}
            >
              {creatingProject ? "收起" : "+ 新建项目"}
            </button>
          </div>

          {creatingProject && (
            <div
              style={{
                padding: 10,
                borderRadius: 9,
                background: "var(--sf-bg)",
                border: "1px solid var(--sf-border)",
                display: "flex",
                flexDirection: "column",
                gap: 8,
              }}
            >
              <div style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>
                项目位于工作文件夹之上，新建后可随时关联多个目录与工作线。
              </div>
              <input
                className="sf-input"
                placeholder="项目名称（如 AI 漫剧第一季）"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
              />
              <SfSelect
                ariaLabel="项目类型"
                value={newType}
                options={PROJECT_TYPE_OPTIONS}
                onChange={setNewType}
                style={{ width: "100%" }}
              />
              <SfSelect
                ariaLabel="指定项目经理 BOT"
                value={newPmBotId}
                options={botSelectOptions}
                onChange={setNewPmBotId}
                placeholder="可选：指派项目经理 BOT"
                style={{ width: "100%" }}
              />
              <button
                type="button"
                className="sf-btn sf-btn-primary"
                disabled={!newName.trim()}
                onClick={() => void handleCreateProject()}
              >
                确认创建
              </button>
            </div>
          )}

          <input
            className="sf-input"
            placeholder="搜索项目名称…"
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
                {st === "all" ? "全部" : st === "active" ? "推进中" : "已暂停"}
              </button>
            ))}
          </div>

          <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 4, flex: 1 }}>
            {loadingList ? (
              <div style={{ padding: 12, color: "var(--sf-ink-3)", fontSize: 12.5 }}>加载项目中…</div>
            ) : filteredProjects.length === 0 ? (
              <div style={{ padding: 12, color: "var(--sf-ink-3)", fontSize: 12.5 }}>暂无匹配项目</div>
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
                      <div style={{ display: "flex", gap: 4, flexShrink: 0 }}>
                        {p.openHumanQuestions > 0 && (
                          <Badge tone="danger">{p.openHumanQuestions} 必答</Badge>
                        )}
                        <Badge tone={p.activeSessionCount > 0 ? "ok" : "neutral"}>
                          {PROJECT_TYPE_ZH[p.type] ?? p.type}
                        </Badge>
                      </div>
                    </div>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 11.5, color: "var(--sf-ink-3)" }}>
                      <span>{p.streamCount > 0 ? `${p.streamCount} 条工作线` : "尚未拆工作线"}</span>
                      <span className="sf-num">{p.progress.label}</span>
                    </div>
                  </button>
                );
              })
            )}
          </div>

          {unassigned.length > 0 && (
            <button
              type="button"
              onClick={() => setSubTab("streams")}
              style={{
                textAlign: "left",
                cursor: "pointer",
                padding: "8px 10px",
                borderRadius: 8,
                background: "var(--sf-warn-soft)",
                border: "1px solid var(--sf-warn-border)",
                fontSize: 12,
                color: "var(--sf-warn)",
              }}
            >
              <strong>{unassigned.length} 条未归属会话</strong> · 点击前往认领到工作线
            </button>
          )}
        </aside>

        {/* Right Project Governance Canvas */}
        <div style={{ display: "flex", flexDirection: "column", gap: 12, minWidth: 0 }}>
          {!detail ? (
            <div className="sf-card" style={{ color: "var(--sf-ink-3)" }}>
              请从左侧选择一个项目，或点击「+ 新建项目」启动新目标。
            </div>
          ) : (
            <>
              {/* Compact Governance Header */}
              <section className="sf-card" style={{ padding: "14px 16px", display: "flex", flexDirection: "column", gap: 10 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12, flexWrap: "wrap" }}>
                  <div style={{ display: "flex", flexDirection: "column", gap: 6, flex: 1, minWidth: 240 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <h2 style={{ margin: 0, fontSize: 18, fontWeight: 700, letterSpacing: "-0.02em" }}>
                        {detail.project.name}
                      </h2>
                      <Badge tone="accent">{PROJECT_TYPE_ZH[detail.project.type] ?? detail.project.type}</Badge>
                      <Badge
                        tone={
                          detail.project.progress.state === "done"
                            ? "ok"
                            : detail.project.progress.state === "in_progress"
                              ? "accent"
                              : "neutral"
                        }
                      >
                        {detail.project.progress.label}
                      </Badge>
                      {detail.keyResults.length > 0 && (
                        <Badge tone="neutral">
                          关键成果 {detail.keyResults.filter((k) => k.status === "achieved").length}/{detail.keyResults.length}
                        </Badge>
                      )}
                    </div>
                    <HonestProgressBar progress={detail.project.progress} compact={detail.project.progress.totalLeaves === 0} />
                  </div>

                  {/* PM BOT + Leader Intercept Controls */}
                  <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      <span style={{ fontSize: 12, color: "var(--sf-ink-3)", whiteSpace: "nowrap" }}>项目经理：</span>
                      <SfSelect
                        ariaLabel="项目经理 BOT"
                        value={detail.project.defaultBotId ?? ""}
                        options={botSelectOptions}
                        onChange={(v) => void handleUpdateGovernance({ defaultBotId: v || null })}
                        style={{ minWidth: 150 }}
                      />
                    </div>
                    <button
                      type="button"
                      className={`sf-btn ${detail.project.leaderQuestionIntercept ? "sf-btn-primary" : ""}`}
                      onClick={() =>
                        void handleUpdateGovernance({
                          leaderQuestionIntercept: !detail.project.leaderQuestionIntercept,
                        })
                      }
                      title="开启后，执行 BOT 提问先路由至对应工作线负责人现场代答；仅升级或高风险审批会暂停等待您拍板"
                    >
                      <StatusDot tone={detail.project.leaderQuestionIntercept ? "ok" : "neutral"} />
                      <span>负责人现场代答：{detail.project.leaderQuestionIntercept ? "已开启" : "已关闭"}</span>
                    </button>
                  </div>
                </div>

                {/* Multi-Directory Roots Strip */}
                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", paddingTop: 4, borderTop: "1px solid var(--sf-border)" }}>
                  <span style={{ fontSize: 12, color: "var(--sf-ink-3)", fontWeight: 500 }}>关联工作文件夹：</span>
                  {detail.roots.length === 0 ? (
                    <span style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>
                      暂未关联（支持为本项目或不同工作线绑定多个本地目录，也支持授权 BOT 自动绑定）
                    </span>
                  ) : (
                    detail.roots.map((r) => (
                      <span
                        key={r.rootId}
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 6,
                          padding: "2px 8px",
                          borderRadius: 6,
                          background: "var(--sf-surface-subtle)",
                          border: "1px solid var(--sf-border)",
                          fontSize: 12,
                        }}
                      >
                        {r.streamName && <Badge tone="accent">{r.streamName}</Badge>}
                        {r.label && <span style={{ color: "var(--sf-ink-2)", fontWeight: 500 }}>{r.label}</span>}
                        <span className="sf-mono" style={{ fontSize: 11.5, color: "var(--sf-ink-3)" }}>{r.path}</span>
                        <button
                          type="button"
                          onClick={() => void handleRemoveRoot(r.rootId)}
                          title="解除目录关联"
                          style={{
                            appearance: "none",
                            border: "none",
                            background: "transparent",
                            color: "var(--sf-ink-3)",
                            cursor: "pointer",
                            padding: "0 2px",
                            fontSize: 13,
                            lineHeight: 1,
                          }}
                        >
                          ×
                        </button>
                      </span>
                    ))
                  )}
                  <button type="button" className="sf-btn" style={{ padding: "3px 9px", fontSize: 12 }} onClick={() => setAddingRoot((v) => !v)}>
                    {addingRoot ? "取消" : "+ 关联目录"}
                  </button>
                </div>

                {addingRoot && (
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", padding: "8px 10px", borderRadius: 8, background: "var(--sf-bg)" }}>
                    <input
                      className="sf-input sf-mono"
                      style={{ flex: 2, minWidth: 200 }}
                      placeholder="本地目录路径（如 I:/app/my-repo）"
                      value={rootPathDraft}
                      onChange={(e) => setRootPathDraft(e.target.value)}
                    />
                    <input
                      className="sf-input"
                      style={{ flex: 1, minWidth: 110 }}
                      placeholder="备注（如 前端仓库）"
                      value={rootLabelDraft}
                      onChange={(e) => setRootLabelDraft(e.target.value)}
                    />
                    <SfSelect
                      ariaLabel="关联到工作线"
                      value={rootStreamDraft}
                      options={streamSelectOptions}
                      onChange={setRootStreamDraft}
                      style={{ minWidth: 140 }}
                    />
                    <button type="button" className="sf-btn sf-btn-primary" disabled={!rootPathDraft.trim()} onClick={() => void handleAddRoot()}>
                      确认关联
                    </button>
                  </div>
                )}

                {/* 3 Crisp One-Screen Sub-Tabs */}
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                  <div className="sf-subtabs" role="tablist" aria-label="项目工作台子页">
                    <button
                      type="button"
                      role="tab"
                      className="sf-subtab"
                      data-active={subTab === "steering"}
                      onClick={() => setSubTab("steering")}
                    >
                      <span>推进小组 &amp; 提问</span>
                      {ticketBuckets.awaitingHuman.length > 0 && (
                        <Badge tone="danger">{ticketBuckets.awaitingHuman.length}</Badge>
                      )}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      className="sf-subtab"
                      data-active={subTab === "streams"}
                      onClick={() => setSubTab("streams")}
                    >
                      <span>工作线与进度 ({detail.streams.length})</span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      className="sf-subtab"
                      data-active={subTab === "goals"}
                      onClick={() => setSubTab("goals")}
                    >
                      <span>目标、关键成果与文档</span>
                    </button>
                  </div>
                </div>
              </section>

              {/* ── Sub-Tab 1: Project Steering Group + Live Question Sidebar ── */}
              {subTab === "steering" && (
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "minmax(0, 1.15fr) minmax(300px, 0.85fr)",
                    gap: 12,
                    alignItems: "start",
                  }}
                >
                  {/* Left: Project Steering Group Chat */}
                  <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10, minWidth: 0 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <div>
                        <strong style={{ fontSize: 14 }}>项目推进小组</strong>
                        <div style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>
                          您、项目经理与各工作线负责人的共享对齐空间，用来共同校准总目标、关键成果与工作线权重
                        </div>
                      </div>
                      {detail.rooms.length > 1 && selectedRoomId && (
                        <SfSelect
                          ariaLabel="切换讨论组"
                          value={selectedRoomId}
                          options={roomOptions}
                          onChange={setSelectedRoomId}
                          style={{ minWidth: 160 }}
                        />
                      )}
                    </div>

                    <div
                      className="sf-pane-scroll"
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        gap: 8,
                        height: 360,
                        padding: 10,
                        borderRadius: 9,
                        background: "var(--sf-surface-subtle)",
                        border: "1px solid var(--sf-border)",
                      }}
                    >
                      {roomMessages.length === 0 ? (
                        <div style={{ color: "var(--sf-ink-3)", fontSize: 12.5, padding: "24px 12px", textAlign: "center" }}>
                          推进小组尚无讨论记录。您可以在这里和项目经理 BOT 一言一语敲定总目标、拆解关键成果并划分各工作线权重。
                        </div>
                      ) : (
                        roomMessages.map((m) => {
                          const km = MSG_KIND_LABEL[m.kind] ?? { label: m.kind, tone: "neutral" as const };
                          return (
                            <div
                              key={m.messageId}
                              style={{
                                padding: "8px 11px",
                                borderRadius: 8,
                                background: m.kind === "decision" ? "var(--sf-accent-soft)" : "var(--sf-surface)",
                                border: `1px solid ${m.kind === "decision" ? "var(--sf-accent-border)" : "var(--sf-border)"}`,
                              }}
                            >
                              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, marginBottom: 4 }}>
                                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                                  <strong style={{ fontSize: 12.5 }}>{m.botName || (m.actor === "owner" ? "您" : m.actor)}</strong>
                                  <Badge tone={km.tone}>{km.label}</Badge>
                                </div>
                                <span style={{ fontSize: 11, color: "var(--sf-ink-3)" }}>
                                  {m.createdAt.slice(5, 16).replace("T", " ")}
                                </span>
                              </div>
                              <div style={{ fontSize: 13, whiteSpace: "pre-wrap", color: "var(--sf-ink)" }}>{m.body}</div>
                            </div>
                          );
                        })
                      )}
                    </div>

                    <div style={{ display: "flex", gap: 8, alignItems: "center", minWidth: 0 }}>
                      <SfSelect
                        ariaLabel="消息类型"
                        value={newMsgKind}
                        options={MSG_KIND_OPTIONS}
                        onChange={setNewMsgKind}
                        style={{ width: 112, flexShrink: 0 }}
                      />
                      <input
                        className="sf-input"
                        style={{ flex: 1, minWidth: 0 }}
                        placeholder="在推进小组发言（对齐目标、关键成果或权重）…"
                        value={newMsgBody}
                        onChange={(e) => setNewMsgBody(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") void handlePostMessage();
                        }}
                      />
                      <button
                        type="button"
                        className="sf-btn sf-btn-primary"
                        style={{ flexShrink: 0 }}
                        disabled={!newMsgBody.trim() || !selectedRoomId}
                        onClick={() => void handlePostMessage()}
                      >
                        发送
                      </button>
                    </div>
                  </section>

                  {/* Right: Live Tiered Question Aggregation Sidebar */}
                  <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                      <div>
                        <strong style={{ fontSize: 14 }}>现场提问聚合栏</strong>
                        <div style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>
                          一线技术细节由负责人代答；仅需您拍板的升级问题会暂停阻塞并置顶于此
                        </div>
                      </div>
                    </div>

                    <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 10, maxHeight: 420 }}>
                      {/* Priority 1: Blocking Human Required */}
                      {ticketBuckets.awaitingHuman.length > 0 ? (
                        ticketBuckets.awaitingHuman.map((t) => (
                          <QuestionTicketCard
                            key={t.ticketId}
                            ticket={t}
                            onError={setError}
                            onAnswered={async () => {
                              setNotice("已提交答复，被暂停的执行 BOT 已立即恢复推进");
                              await Promise.all([loadList(), loadDetail(detail.project.key)]);
                            }}
                          />
                        ))
                      ) : (
                        <div
                          style={{
                            padding: "16px 12px",
                            borderRadius: 9,
                            background: "var(--sf-ok-soft)",
                            border: "1px solid var(--sf-ok-border)",
                            color: "var(--sf-ok)",
                            fontSize: 12.5,
                          }}
                        >
                          当前没有阻塞等待您拍板的问题。各工作线正在由负责人自主推进。
                        </div>
                      )}

                      {/* Priority 2: Currently with Team Leader / PM */}
                      {ticketBuckets.activeLeader.length > 0 && (
                        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                          <div style={{ fontSize: 12, fontWeight: 600, color: "var(--sf-ink-2)" }}>
                            负责人正在现场处理 ({ticketBuckets.activeLeader.length})
                          </div>
                          {ticketBuckets.activeLeader.map((t) => (
                            <QuestionTicketCard
                              key={t.ticketId}
                              ticket={t}
                              onError={setError}
                              onAnswered={async () => {
                                await Promise.all([loadList(), loadDetail(detail.project.key)]);
                              }}
                            />
                          ))}
                        </div>
                      )}

                      {/* Priority 3: Folded Leader-Handled Audit */}
                      {ticketBuckets.handled.length > 0 && (
                        <div style={{ borderTop: "1px solid var(--sf-border)", paddingTop: 8 }}>
                          <button
                            type="button"
                            className="sf-btn"
                            style={{ width: "100%", justifyContent: "space-between" }}
                            onClick={() => setShowLeaderAudit((v) => !v)}
                          >
                            <span>已现场答复记录（{ticketBuckets.handled.length} 条，免打扰留痕）</span>
                            <span>{showLeaderAudit ? "收起" : "展开查看"}</span>
                          </button>
                          {showLeaderAudit && (
                            <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 8 }}>
                              {ticketBuckets.handled.map((t) => (
                                <QuestionTicketCard
                                  key={t.ticketId}
                                  ticket={t}
                                  onError={setError}
                                  onAnswered={async () => {
                                    await loadDetail(detail.project.key);
                                  }}
                                />
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </section>
                </div>
              )}

              {/* ── Sub-Tab 2: Streams, Team Leaders, Two-Level Progress & Sessions ── */}
              {subTab === "streams" && (
                <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                  <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <div>
                        <strong style={{ fontSize: 14 }}>工作线与时间线汇总进度</strong>
                        <div style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>
                          每条工作线由团队负责人 BOT 维护时间线任务树，按权重汇总形成项目总进度（权重不干涉后台调度）
                        </div>
                      </div>
                      <div style={{ display: "flex", gap: 8 }}>
                        <button type="button" className="sf-btn" onClick={() => void handleRunPatrol()}>
                          项目经理一键巡视
                        </button>
                        <button type="button" className="sf-btn sf-btn-primary" onClick={() => setCreatingStream((v) => !v)}>
                          {creatingStream ? "取消" : "+ 新建工作线"}
                        </button>
                      </div>
                    </div>

                    {patrolReport && (
                      <div
                        style={{
                          padding: "11px 13px",
                          borderRadius: 9,
                          background: "var(--sf-accent-soft)",
                          border: "1px solid var(--sf-accent-border)",
                          display: "flex",
                          flexDirection: "column",
                          gap: 6,
                        }}
                      >
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                          <strong style={{ fontSize: 13 }}>项目巡视简报 · 总进度 {patrolReport.overallProgress.label}</strong>
                          <button type="button" className="sf-btn" style={{ padding: "2px 8px" }} onClick={() => setPatrolReport(null)}>
                            关闭
                          </button>
                        </div>
                        <div style={{ fontSize: 12.5, color: "var(--sf-ink-2)", display: "flex", gap: 14, flexWrap: "wrap" }}>
                          <span>关键成果：{patrolReport.keyResultsSummary.achieved}/{patrolReport.keyResultsSummary.total} 已达成</span>
                          {patrolReport.keyResultsSummary.atRisk > 0 && (
                            <span style={{ color: "var(--sf-warn)" }}>有风险：{patrolReport.keyResultsSummary.atRisk} 项</span>
                          )}
                          <span>待您必答：{patrolReport.awaitingHumanTickets} 条</span>
                          <span>负责人处理中：{patrolReport.routedLeaderTickets} 条</span>
                        </div>
                        {patrolReport.streams.some((s) => s.alert) && (
                          <div style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: 12, color: "var(--sf-warn)" }}>
                            {patrolReport.streams.filter((s) => s.alert).map((s) => (
                              <div key={s.streamId}>• {s.name}：{s.alert}</div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}

                    {creatingStream && (
                      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", padding: 10, borderRadius: 8, background: "var(--sf-bg)" }}>
                        <input
                          className="sf-input"
                          style={{ flex: 1, minWidth: 140 }}
                          placeholder="工作线名称（如 研发线 / 设计线）"
                          value={streamNameDraft}
                          onChange={(e) => setStreamNameDraft(e.target.value)}
                        />
                        <input
                          className="sf-input"
                          style={{ flex: 1.5, minWidth: 160 }}
                          placeholder="职责简述（可选）"
                          value={streamDescDraft}
                          onChange={(e) => setStreamDescDraft(e.target.value)}
                        />
                        <SfSelect
                          ariaLabel="工作线负责人 BOT"
                          value={streamLeaderDraft}
                          options={botSelectOptions}
                          onChange={setStreamLeaderDraft}
                          style={{ minWidth: 150 }}
                        />
                        <input
                          type="number"
                          className="sf-input sf-num"
                          style={{ width: 84 }}
                          min={0}
                          max={1000}
                          value={streamWeightDraft}
                          onChange={(e) => setStreamWeightDraft(e.target.value)}
                          title="展示权重"
                        />
                        <button type="button" className="sf-btn sf-btn-primary" disabled={!streamNameDraft.trim()} onClick={() => void handleCreateStream()}>
                          确认新建
                        </button>
                      </div>
                    )}

                    {detail.streams.length === 0 ? (
                      <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)", padding: "8px 0" }}>
                        该项目尚未划分工作线。点击右上角「+ 新建工作线」并为每条线指定团队负责人 BOT。
                      </div>
                    ) : (
                      <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: 300 }}>
                        {detail.streams.map((st) => {
                          const share =
                            totalWeight > 0 && st.progressWeight !== null
                              ? Math.round((st.progressWeight / totalWeight) * 100)
                              : null;
                          return (
                            <div
                              key={st.streamId}
                              style={{
                                padding: "10px 12px",
                                borderRadius: 9,
                                background: "var(--sf-surface-subtle)",
                                border: "1px solid var(--sf-border)",
                                display: "flex",
                                flexDirection: "column",
                                gap: 8,
                              }}
                            >
                              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                                  <strong style={{ fontSize: 13.5 }}>{st.name}</strong>
                                  <Badge tone="neutral">{st.sessionCount} 个会话</Badge>
                                  {st.status === "archived" && <Badge tone="neutral">已归档</Badge>}
                                  {st.description && <span style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>{st.description}</span>}
                                </div>
                                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                                  <span style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>负责人：</span>
                                  <SfSelect
                                    ariaLabel={`${st.name} 负责人`}
                                    value={st.leaderBotId ?? ""}
                                    options={botSelectOptions}
                                    onChange={(v) => void handleAssignStreamLeader(st.streamId, v)}
                                    style={{ minWidth: 148 }}
                                  />
                                  {editingWeightId === st.streamId ? (
                                    <>
                                      <input
                                        type="number"
                                        min={0}
                                        max={1000}
                                        className="sf-input sf-num"
                                        style={{ width: 76 }}
                                        value={weightDraft}
                                        onChange={(e) => setWeightDraft(e.target.value)}
                                      />
                                      <button type="button" className="sf-btn sf-btn-primary" onClick={() => void handleSaveWeight(st.streamId)}>
                                        保存
                                      </button>
                                      <button type="button" className="sf-btn" onClick={() => setEditingWeightId(null)}>
                                        取消
                                      </button>
                                    </>
                                  ) : (
                                    <>
                                      <Badge tone="accent">
                                        {st.progressWeight !== null
                                          ? `权重 ${st.progressWeight}${share !== null ? `（占比 ${share}%）` : ""}`
                                          : "默认均分"}
                                      </Badge>
                                      <button
                                        type="button"
                                        className="sf-btn"
                                        onClick={() => {
                                          setEditingWeightId(st.streamId);
                                          setWeightDraft(String(st.progressWeight ?? 50));
                                        }}
                                      >
                                        调权重
                                      </button>
                                    </>
                                  )}
                                </div>
                              </div>
                              <HonestProgressBar progress={st.progress} />
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </section>

                  {/* Active Sessions + Unassigned Session Claiming */}
                  <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                      <strong style={{ fontSize: 14 }}>项目关联会话 ({detail.sessions.length})</strong>
                      <span style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>实时跟踪执行会话的时间线树与写入边界</span>
                    </div>

                    {detail.scopeOverlaps.length > 0 && (
                      <div
                        role="alert"
                        style={{
                          padding: "8px 11px",
                          borderRadius: 8,
                          background: "var(--sf-warn-soft)",
                          border: "1px solid var(--sf-warn-border)",
                          color: "var(--sf-warn)",
                          fontSize: 12.5,
                        }}
                      >
                        检测到 {detail.scopeOverlaps.length} 处并发写入范围重叠：{detail.scopeOverlaps[0]!.reason}
                      </div>
                    )}

                    <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: 260 }}>
                      {detail.sessions.length === 0 ? (
                        <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>
                          当前项目尚无活跃会话。在关联目录下打开 DSH 会话会自动归属，或在下方认领现有会话。
                        </div>
                      ) : (
                        detail.sessions.map((sess) => {
                          const pres = presenceBySession.get(sess.sessionUid);
                          const streamName = detail.streams.find((s) => s.streamId === sess.streamId)?.name;
                          return (
                            <div
                              key={sess.sessionUid}
                              style={{
                                padding: "9px 11px",
                                borderRadius: 8,
                                background: "var(--sf-surface-subtle)",
                                border: "1px solid var(--sf-border)",
                                display: "flex",
                                flexDirection: "column",
                                gap: 6,
                              }}
                            >
                              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                                <div style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0 }}>
                                  <StatusDot tone={sess.status === "active" ? "ok" : sess.status === "idle" ? "warn" : "neutral"} />
                                  <strong style={{ fontSize: 13 }}>{sess.title || "未命名会话"}</strong>
                                  {streamName && <Badge tone="accent">{streamName}</Badge>}
                                </div>
                                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                                  <SfSelect
                                    ariaLabel="切换执行 BOT"
                                    value={sess.botId}
                                    options={bots.map((b) => ({ value: b.botId, label: b.name }))}
                                    onChange={(v) => void handleSwitchBot(sess.sessionUid, v)}
                                    style={{ minWidth: 130 }}
                                  />
                                  {props.openSession && (
                                    <button type="button" className="sf-btn" onClick={() => props.openSession!(sess.sessionId)}>
                                      跳转会话
                                    </button>
                                  )}
                                </div>
                              </div>
                              {sess.timelineSummary && <TimelineBar metrics={sess.timelineSummary} />}
                              {pres && pres.writeScopes.length > 0 && (
                                <div style={{ fontSize: 11.5, color: "var(--sf-ink-3)" }}>
                                  声明写入范围：{pres.writeScopes.join("，")}
                                </div>
                              )}
                            </div>
                          );
                        })
                      )}
                    </div>

                    {unassigned.length > 0 && (
                      <div style={{ borderTop: "1px solid var(--sf-border)", paddingTop: 10, display: "flex", flexDirection: "column", gap: 6 }}>
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                          <strong style={{ fontSize: 13, color: "var(--sf-warn)" }}>待认领的未归属会话 ({unassigned.length})</strong>
                          {detail.streams.length > 0 && (
                            <SfSelect
                              ariaLabel="认领目标工作线"
                              value={claimStreamId}
                              options={streamSelectOptions}
                              onChange={setClaimStreamId}
                              style={{ minWidth: 160 }}
                            />
                          )}
                        </div>
                        {unassigned.slice(0, 6).map((u) => (
                          <div
                            key={u.sessionUid}
                            style={{
                              display: "flex",
                              justifyContent: "space-between",
                              alignItems: "center",
                              gap: 8,
                              padding: "7px 10px",
                              borderRadius: 7,
                              background: "var(--sf-surface-subtle)",
                              border: "1px solid var(--sf-border)",
                            }}
                          >
                            <div style={{ minWidth: 0 }}>
                              <div style={{ fontSize: 12.5, fontWeight: 500 }}>{u.title || "未命名会话"}</div>
                              {u.cwd && <div className="sf-mono" style={{ fontSize: 11, color: "var(--sf-ink-3)" }}>{u.cwd}</div>}
                            </div>
                            <button type="button" className="sf-btn sf-btn-primary" onClick={() => void handleClaimSession(u.sessionUid)}>
                              归入本项目
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </section>
                </div>
              )}

              {/* ── Sub-Tab 3: Key Results (KR), Goal Document & Project Docs ── */}
              {subTab === "goals" && (
                <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                  {/* Structured Key Results */}
                  <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <div>
                        <strong style={{ fontSize: 14 }}>关键成果清单（您最关注的核心里程碑）</strong>
                        <div style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>
                          由您与项目经理 BOT 共同敲定；日常琐碎执行交由团队负责人消化，这里只呈现真正关乎成败的关键结果
                        </div>
                      </div>
                      <button type="button" className="sf-btn sf-btn-primary" onClick={() => setAddingKr((v) => !v)}>
                        {addingKr ? "取消" : "+ 新增关键成果"}
                      </button>
                    </div>

                    {addingKr && (
                      <div style={{ display: "flex", flexDirection: "column", gap: 8, padding: 10, borderRadius: 8, background: "var(--sf-bg)" }}>
                        <input
                          className="sf-input"
                          placeholder="关键成果描述（如：第一集样片完成配音与成片验收）"
                          value={krTitleDraft}
                          onChange={(e) => setKrTitleDraft(e.target.value)}
                        />
                        <input
                          className="sf-input"
                          placeholder="验收标准（如：画面无穿帮、节奏达标并经您确认通过）"
                          value={krAcceptDraft}
                          onChange={(e) => setKrAcceptDraft(e.target.value)}
                        />
                        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                          <SfSelect
                            ariaLabel="关联工作线"
                            value={krStreamDraft}
                            options={streamSelectOptions}
                            onChange={setKrStreamDraft}
                            style={{ minWidth: 150 }}
                          />
                          <SfSelect
                            ariaLabel="负责 BOT"
                            value={krOwnerDraft}
                            options={botSelectOptions}
                            onChange={setKrOwnerDraft}
                            style={{ minWidth: 150 }}
                          />
                          <button type="button" className="sf-btn sf-btn-primary" disabled={!krTitleDraft.trim()} onClick={() => void handleSaveKr()}>
                            保存关键成果
                          </button>
                        </div>
                      </div>
                    )}

                    {detail.keyResults.length === 0 ? (
                      <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>
                        暂未登记关键成果。点击右上角「+ 新增关键成果」，或在推进小组中让项目经理 BOT 帮您梳理。
                      </div>
                    ) : (
                      <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 7, maxHeight: 240 }}>
                        {detail.keyResults.map((kr) => {
                          const km = KR_STATUS_META[kr.status] ?? { label: kr.status, tone: "neutral" as const };
                          return (
                            <div
                              key={kr.krId}
                              style={{
                                display: "flex",
                                justifyContent: "space-between",
                                alignItems: "center",
                                gap: 10,
                                padding: "9px 11px",
                                borderRadius: 8,
                                background: "var(--sf-surface-subtle)",
                                border: "1px solid var(--sf-border)",
                                flexWrap: "wrap",
                              }}
                            >
                              <div style={{ minWidth: 0, flex: 1 }}>
                                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                                  <Badge tone={km.tone}>{km.label}</Badge>
                                  <strong style={{ fontSize: 13.5 }}>{kr.title}</strong>
                                  {kr.streamName && <Badge tone="neutral">{kr.streamName}</Badge>}
                                  {kr.ownerBotName && <span style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>负责：{kr.ownerBotName}</span>}
                                </div>
                                {kr.acceptance && (
                                  <div style={{ fontSize: 12, color: "var(--sf-ink-2)", marginTop: 3 }}>
                                    验收标准：{kr.acceptance}
                                  </div>
                                )}
                              </div>
                              <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                                <SfSelect
                                  ariaLabel="更新关键成果状态"
                                  value={kr.status}
                                  options={KR_STATUS_OPTIONS}
                                  onChange={(v) => void handleUpdateKrStatus(kr, v)}
                                  style={{ minWidth: 104 }}
                                />
                                <button type="button" className="sf-btn" onClick={() => void handleDeleteKr(kr.krId)}>
                                  移除
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </section>

                  {/* Isolated GoalBlock with key={detail.project.key} */}
                  <GoalBlock
                    key={detail.project.key}
                    projectKey={detail.project.key}
                    projectName={detail.project.name}
                    goalDoc={detail.goalDoc}
                    onSaved={async () => {
                      await Promise.all([loadList(), loadDetail(detail.project.key)]);
                    }}
                  />

                  {/* Project Docs */}
                  {detail.docs.length > 0 && (
                    <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                      <strong style={{ fontSize: 14 }}>项目文档 ({detail.docs.length})</strong>
                      <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 5, maxHeight: 200 }}>
                        {detail.docs.map((d) => (
                          <div
                            key={d.docId}
                            style={{
                              display: "flex",
                              justifyContent: "space-between",
                              alignItems: "center",
                              gap: 8,
                              padding: "7px 10px",
                              borderRadius: 7,
                              background: "var(--sf-surface-subtle)",
                              border: "1px solid var(--sf-border)",
                            }}
                          >
                            <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                              <strong style={{ fontSize: 13 }}>{d.title}</strong>
                              <Badge tone="neutral">v{d.version}</Badge>
                            </div>
                            <button type="button" className="sf-btn" onClick={() => void handlePreviewDoc(d.docId)}>
                              预览正文
                            </button>
                          </div>
                        ))}
                      </div>
                      {previewDoc && (
                        <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 4 }}>
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                            <strong style={{ fontSize: 13 }}>{previewDoc.doc.title}（v{previewDoc.doc.version}）</strong>
                            <button type="button" className="sf-btn" onClick={() => setPreviewDoc(null)}>关闭预览</button>
                          </div>
                          <pre className="sf-pre" style={{ maxHeight: 240 }}>{previewDoc.content}</pre>
                        </div>
                      )}
                    </section>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
