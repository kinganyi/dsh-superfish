import { BusyLabel } from "../../components/BusyLabel.tsx";
/**
 * 项目资产与治理抽屉 (`v2/src/client/pages/projects/ProjectManageDrawer.tsx`)。
 *
 * 承载所有管理、创建、编辑、岗位花名册、目录关联、会话归属、目标文档与成果区目录配置能力，
 * 保证零功能丢失，同时让主视图保持极致纯净、聚焦「目标 / 分支线进度 / 待处理 / 项目推进组」。
 * 全部采用全站统一交互原语：`SfGlassDrawer` + `SfSelect` + `SfConfirmAction` + `SfInlineEdit`。
 */
import { useState, type ReactNode } from "react";
import {
  fetchSuperfish,
  jsonRequestInit,
  type BotBriefDto,
  type DocContentDto,
  type ProjectDetailDto,
  type ProjectMembershipDto,
  type ProjectSummaryDto,
  type SessionDto,
  type StreamDto,
} from "../../api.ts";
import {
  Badge,
  CoordTag,
  SfConfirmAction,
  SfGlassDrawer,
  SfInlineEdit,
  StatusDot,
} from "../../components/Primitives.tsx";
import { SfSelect, type SfSelectOption } from "../../components/SfSelect.tsx";
import { GoalBlock } from "./GoalBlock.tsx";
import { ArtifactRootsPanel } from "./ArtifactRootsPanel.tsx";
import { ProjectRuntimePanel } from "./ProjectRuntimePanel.tsx";
import { ProjectRosterBar } from "./ProjectRosterBar.tsx";
import { classifySessionScope } from "./sessionScope.ts";
import { deriveSessionBinding } from "./rosterView.ts";
import { shortHostSessionId } from "../../../domain/session-membership.ts";

export type ManageDrawerTab = "goal" | "roster" | "streams" | "krs" | "sessions" | "runtime" | "roots" | "settings" | "create";

const TYPE_OPTIONS: readonly SfSelectOption[] = [
  { value: "code", label: "软件研发" },
  { value: "content", label: "内容创作" },
  { value: "ops", label: "运营运维" },
  { value: "mixed", label: "混合协同" },
];

const STATUS_OPTIONS: readonly SfSelectOption[] = [
  { value: "active", label: "推进中" },
  { value: "paused", label: "已暂停" },
  { value: "archived", label: "已归档" },
];

const WEIGHT_OPTIONS: readonly SfSelectOption[] = [
  { value: "10", label: "权重 10" },
  { value: "20", label: "权重 20" },
  { value: "30", label: "权重 30" },
  { value: "40", label: "权重 40" },
  { value: "50", label: "权重 50" },
  { value: "60", label: "权重 60" },
  { value: "80", label: "权重 80" },
];

export function ProjectManageDrawer(props: {
  readonly feedback: ReactNode;
  readonly open: boolean;
  readonly tab: ManageDrawerTab;
  readonly onTabChange: (tab: ManageDrawerTab) => void;
  readonly onClose: () => void;
  readonly detail: ProjectDetailDto | null;
  readonly memberships: readonly ProjectMembershipDto[];
  readonly bots: readonly BotBriefDto[];
  readonly projects: readonly ProjectSummaryDto[];
  readonly unassigned: readonly SessionDto[];
  readonly openSession?: (sessionId: string) => void;
  readonly onRefresh: () => Promise<void>;
  readonly onSelectProject: (key: string) => void;
  readonly onError: (err: { readonly code: string; readonly message: string }) => void;
  readonly onNotice: (msg: string) => void;
}): ReactNode {
  const { detail, bots, unassigned } = props;
  const [busy, setBusy] = useState<string | null>(null);

  const [assigned,setAssigned] = useState(false);
  const [find,setFind] = useState("");
  const matches = (s: SessionDto) => [s.sessionId, "#" + shortHostSessionId(s.sessionId), s.title, s.botName, s.cwd]
    .some(t=>t?.toLowerCase().includes(find.trim().toLowerCase()));

  // Create Project form
  const [newName, setNewName] = useState("");
  const [newType, setNewType] = useState("code");
  const [newPmBotId, setNewPmBotId] = useState("");
  const [newPmSessionTitle, setNewPmSessionTitle] = useState("");

  // Create Stream form
  const [streamName, setStreamName] = useState("");
  const [streamDesc, setStreamDesc] = useState("");
  const [streamLeader, setStreamLeader] = useState("");
  const [streamLeaderSessionTitle, setStreamLeaderSessionTitle] = useState("");
  // Per-stream leader edit (requires an explicit session title — three-factor provisioning).
  const [leaderEdit, setLeaderEdit] = useState<{ readonly streamId: string; readonly botId: string; readonly sessionTitle: string } | null>(null);

  // Add Root form
  const [rootPath, setRootPath] = useState("");
  const [rootLabel, setRootLabel] = useState("");
  const [rootStream, setRootStream] = useState("");

  // Claim Session stream target
  const [claimByUid, setClaimByUid] = useState<Record<string, string>>({});

  // Preview doc
  const [previewDoc, setPreviewDoc] = useState<DocContentDto | null>(null);

  const botOptions: SfSelectOption[] = [
    { value: "", label: "未指派" },
    ...bots.map((b) => ({ value: b.botId, label: b.isFlagship ? `${b.name}（默认）` : b.name })),
  ];

  const streamOptions: SfSelectOption[] = [
    { value: "", label: "不限定工作线" },
    ...(detail?.streams ?? []).map((s) => ({ value: s.streamId, label: s.name })),
  ];

  const handleCreateProject = async (): Promise<void> => {
    if (!newName.trim()) return;
    if (newPmBotId && !newPmSessionTitle.trim()) {
      props.onError({ code: "SESSION_TITLE_REQUIRED", message: "请填写项目经理会话名" });
      return;
    }
    setBusy("create");
    const res = await fetchSuperfish<ProjectSummaryDto>(
      "/projects",
      jsonRequestInit({
        name: newName.trim(),
        type: newType,
        defaultBotId: newPmBotId || null,
        ...(newPmBotId ? { sessionTitle: newPmSessionTitle.trim() } : {}),
      }),
    );
    setBusy(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: `新建项目失败：${res.message}` });
      return;
    }
    setNewName("");
    setNewPmBotId("");
    setNewPmSessionTitle("");
    props.onNotice(`已新建项目「${res.data.name || newName.trim()}」`);
    await props.onRefresh();
    if (res.data.key) props.onSelectProject(res.data.key);
    props.onClose();
  };

  const handlePatchProject = async (patch: Record<string, unknown>, label: string): Promise<void> => {
    if (!detail) return;
    setBusy("patch");
    const res = await fetchSuperfish<ProjectSummaryDto>(
      `/projects/${encodeURIComponent(detail.project.key)}`,
      jsonRequestInit(patch, "PATCH"),
    );
    setBusy(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: `${label}失败：${res.message}` });
      return;
    }
    props.onNotice(`${label}已生效`);
    await props.onRefresh();
  };

  const handleToggleGovernance = async (): Promise<void> => {
    if (!detail) return;
    setBusy("gov");
    const res = await fetchSuperfish<ProjectSummaryDto>(
      `/projects/${encodeURIComponent(detail.project.key)}/governance`,
      jsonRequestInit({ leaderQuestionIntercept: !detail.project.leaderQuestionIntercept }, "PATCH"),
    );
    setBusy(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: `更新设置失败：${res.message}` });
      return;
    }
    props.onNotice("负责人优先答复已更新");
    await props.onRefresh();
  };

  const handleDeleteProject = async (): Promise<void> => {
    if (!detail) return;
    setBusy("delete");
    const res = await fetchSuperfish(
      `/projects/${encodeURIComponent(detail.project.key)}`,
      jsonRequestInit({ confirmed: true }, "DELETE"),
    );
    setBusy(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: `删除项目失败：${res.message}` });
      return;
    }
    props.onNotice(`已删除项目「${detail.project.name}」`);
    props.onClose();
    await props.onRefresh();
  };

  const handleCreateStream = async (): Promise<void> => {
    if (!detail || !streamName.trim()) return;
    if (streamLeader && !streamLeaderSessionTitle.trim()) {
      props.onError({ code: "SESSION_TITLE_REQUIRED", message: "请填写负责人会话名" });
      return;
    }
    setBusy("stream");
    const res = await fetchSuperfish(
      `/projects/${encodeURIComponent(detail.project.key)}/streams`,
      jsonRequestInit({
        name: streamName.trim(),
        description: streamDesc.trim(),
        leaderBotId: streamLeader || null,
        ...(streamLeader ? { leaderSessionTitle: streamLeaderSessionTitle.trim() } : {}),
      }),
    );
    setBusy(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: `新建工作线失败：${res.message}` });
      return;
    }
    setStreamName("");
    setStreamDesc("");
    setStreamLeader("");
    setStreamLeaderSessionTitle("");
    props.onNotice("已创建工作线");
    await props.onRefresh();
  };

  const handleStreamLeader = async (streamId: string, leaderBotId: string, sessionTitle: string): Promise<void> => {
    if (!detail) return;
    if (leaderBotId && !sessionTitle.trim()) {
      props.onError({ code: "SESSION_TITLE_REQUIRED", message: "请填写负责人会话名" });
      return;
    }
    const res = await fetchSuperfish(
      `/projects/${encodeURIComponent(detail.project.key)}/streams/${encodeURIComponent(streamId)}/leader`,
      jsonRequestInit(
        { leaderBotId: leaderBotId || null, ...(leaderBotId ? { sessionTitle: sessionTitle.trim() } : {}) },
        "PATCH",
      ),
    );
    if (!res.ok) {
      props.onError({ code: res.code, message: `调整负责人失败：${res.message}` });
      return;
    }
    setLeaderEdit(null);
    props.onNotice(leaderBotId ? "已更新工作线负责人并绑定会话" : "已清空工作线负责人");
    await props.onRefresh();
  };

  const handleStreamWeight = async (streamId: string, weight: number): Promise<void> => {
    if (!detail) return;
    const res = await fetchSuperfish(
      `/projects/${encodeURIComponent(detail.project.key)}/streams/${encodeURIComponent(streamId)}/weight`,
      jsonRequestInit({ weight }, "PATCH"),
    );
    if (!res.ok) {
      props.onError({ code: res.code, message: `调整权重失败：${res.message}` });
      return;
    }
    await props.onRefresh();
  };

  const handleAddRoot = async (): Promise<void> => {
    if (!detail || !rootPath.trim()) return;
    setBusy("root");
    const res = await fetchSuperfish(
      `/projects/${encodeURIComponent(detail.project.key)}/roots`,
      jsonRequestInit({ path: rootPath.trim(), label: rootLabel.trim() || rootPath.trim(), streamId: rootStream || null }),
    );
    setBusy(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: `关联目录失败：${res.message}` });
      return;
    }
    setRootPath("");
    setRootLabel("");
    props.onNotice("已关联工作目录");
    await props.onRefresh();
  };

  const handleRemoveRoot = async (rootId: string): Promise<void> => {
    if (!detail) return;
    const res = await fetchSuperfish(
      `/projects/${encodeURIComponent(detail.project.key)}/roots/${encodeURIComponent(rootId)}`,
      { method: "DELETE" },
    );
    if (!res.ok) {
      props.onError({ code: res.code, message: `解除关联失败：${res.message}` });
      return;
    }
    await props.onRefresh();
  };

  const handleClaimSession = async (sessionUid: string, streamId: string | null): Promise<void> => {
    if (!detail) return;
    setBusy(`claim:${sessionUid}`);
    const res = await fetchSuperfish(
      `/sessions/${encodeURIComponent(sessionUid)}/claim`,
      jsonRequestInit({ projectId: detail.project.projectId, streamId }),
    );
    setBusy(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: `归入会话失败：${res.message}` });
      return;
    }
    const claimNotice = detail.sessions.some(s => s.sessionUid === sessionUid)
      ? "已更新会话所属工作线（仅项目归属，不等于成员岗位；不能发言或访问成员资料，需到花名册绑定岗位）"
      : "会话已归入当前项目（仅项目归属，不等于成员岗位；不能发言或访问成员资料，需到花名册绑定岗位）";
    props.onNotice(claimNotice);
    await props.onRefresh();
  };

  const handleUnclaimSession = async (sessionUid: string): Promise<void> => {
    const res = await fetchSuperfish(`/sessions/${encodeURIComponent(sessionUid)}/unclaim`, jsonRequestInit({}));
    if (!res.ok) {
      props.onError({ code: res.code, message: `移出会话失败：${res.message}` });
      return;
    }
    await props.onRefresh();
  };

  const handleAssignBot = async (sessionUid: string, botId: string): Promise<void> => {
    const res = await fetchSuperfish(`/sessions/${encodeURIComponent(sessionUid)}/bot`, jsonRequestInit({ botId }));
    if (!res.ok) {
      props.onError({ code: res.code, message: `切换执行 BOT 失败：${res.message}` });
      return;
    }
    await props.onRefresh();
  };

  const handleSyncSessions = async (): Promise<void> => {
    setBusy("sync");
    const res = await fetchSuperfish("/sessions/sync", jsonRequestInit({}));
    setBusy(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: `同步会话失败：${res.message}` });
      return;
    }
    props.onNotice("已同步活跃会话");
    await props.onRefresh();
  };

  const handlePreviewDoc = async (docId: string): Promise<void> => {
    const res = await fetchSuperfish<DocContentDto>(`/docs/${encodeURIComponent(docId)}/content`);
    if (res.ok) setPreviewDoc(res.data);
  };

  const isCreateMode = props.tab === "create";
  const drawerTabs: ReadonlyArray<{ readonly id: ManageDrawerTab; readonly label: string }> = [
    { id: "goal", label: "目标" },
    { id: "roster", label: "花名册" },
    { id: "streams", label: "工作线" },
    { id: "krs", label: "成果区目录" },
    { id: "sessions", label: `会话归属` },
    { id: "runtime", label: "运行位置" },
    { id: "roots", label: "目录" },
    { id: "settings", label: "设置" },
  ];

  return (
    <SfGlassDrawer
      open={props.open}
      width={800}
      panelStyle={{ height: "min(820px, 88vh)" }}
      coord={isCreateMode ? "NEW" : detail?.project.key.toUpperCase()}
      title={isCreateMode ? "新建项目" : `${detail?.project.name ?? "项目"} · 项目管理`}
      subtitle={isCreateMode ? "配置基本信息与项目经理" : undefined}
      onClose={props.onClose}
    >
      {!isCreateMode && detail && (
        <div className="sf-subtabs" style={{
          flexWrap: "wrap", width: "100%", position: "sticky", top: 0, zIndex: 2,
          background: "var(--sf-surface)",
        }}>
          {drawerTabs.map((t) => (
            <button
              key={t.id}
              type="button"
              className="sf-subtab"
              data-active={props.tab === t.id}
              onClick={() => props.onTabChange(t.id)}
            >
              {t.label}
            </button>
          ))}
        </div>
      )}

      {props.feedback}
      {/* ── Create Project ── */}
      {isCreateMode && (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <label style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 13 }}>
            <span style={{ color: "var(--sf-ink-2)", fontWeight: 600 }}>项目名称</span>
            <input
              className="sf-input"
              placeholder="例如：SuperFish 前端视觉重构"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
            />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 13 }}>
            <span style={{ color: "var(--sf-ink-2)", fontWeight: 600 }}>项目类型</span>
            <SfSelect ariaLabel="项目类型" value={newType} options={TYPE_OPTIONS} onChange={setNewType} />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 13 }}>
            <span style={{ color: "var(--sf-ink-2)", fontWeight: 600 }}>默认项目经理 BOT</span>
            <SfSelect ariaLabel="默认项目经理" value={newPmBotId} options={botOptions} onChange={setNewPmBotId} />
          </label>
          {newPmBotId && (
            <label style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 13 }}>
              <span style={{ color: "var(--sf-ink-2)", fontWeight: 600 }}>项目经理会话名（必填）</span>
              <input
                className="sf-input"
                placeholder="例如：漫剧项目 · 项目经理"
                aria-label="默认项目经理会话名"
                value={newPmSessionTitle}
                onChange={(e) => setNewPmSessionTitle(e.target.value)}
              />
            </label>
          )}
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 8 }}>
            <button type="button" className="sf-btn" onClick={props.onClose}>取消</button>
            <button
              type="button"
              className="sf-btn sf-btn-primary"
              disabled={!newName.trim() || Boolean(newPmBotId && !newPmSessionTitle.trim()) || busy === "create"}
              onClick={() => void handleCreateProject()}
            >
              <BusyLabel busy={busy === "create"} pending="创建中…">确认创建</BusyLabel>
            </button>
          </div>
        </div>
      )}

      {/* ── Goal Document & Project Docs ── */}
      {!isCreateMode && detail && props.tab === "goal" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <GoalBlock
            key={detail.project.key}
            projectKey={detail.project.key}
            projectName={detail.project.name}
            goalDoc={detail.goalDoc}
            onSaved={props.onRefresh}
          />
          {detail.docs.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <div style={{ fontSize: 13, fontWeight: 600, color: "var(--sf-ink-2)" }}>
                关联项目文档（{detail.docs.length}）
              </div>
              {detail.docs.map((doc) => (
                <div
                  key={doc.docId}
                  className="sf-well"
                  style={{ padding: "8px 10px", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 13, fontWeight: 600 }}>{doc.title}</div>
                    <div className="sf-mono" style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
                      {doc.path} · v{doc.version}
                    </div>
                  </div>
                  <button type="button" className="sf-btn sf-btn-sm" onClick={() => void handlePreviewDoc(doc.docId)}>
                    预览
                  </button>
                </div>
              ))}
              {previewDoc && (
                <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 4 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <strong style={{ fontSize: 13 }}>{previewDoc.doc.title}</strong>
                    <button type="button" className="sf-btn sf-btn-ghost sf-btn-sm" onClick={() => setPreviewDoc(null)}>
                      收起
                    </button>
                  </div>
                  <pre className="sf-pre">{previewDoc.content}</pre>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* ── Roster Bar ── */}
      {!isCreateMode && detail && props.tab === "roster" && (
        <ProjectRosterBar
          projectKey={detail.project.key}
          memberships={props.memberships}
          streams={detail.streams}
          bots={bots}
          sessions={[...detail.sessions, ...props.unassigned]}
          openSession={props.openSession}
          onChanged={props.onRefresh}
          onError={props.onError}
          onNotice={props.onNotice}
        />
      )}

      {/* ── Streams Management ── */}
      {!isCreateMode && detail && props.tab === "streams" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div className="sf-well" style={{ padding: 11, display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: "var(--sf-ink-2)" }}>新建工作线</div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              <input
                className="sf-input"
                style={{ flex: 1, minWidth: 140 }}
                placeholder="工作线名称"
                value={streamName}
                onChange={(e) => setStreamName(e.target.value)}
              />
              <SfSelect ariaLabel="负责人" value={streamLeader} options={botOptions} onChange={setStreamLeader} style={{ minWidth: 130 }} />
            </div>
            <input
              className="sf-input"
              placeholder="职责范围说明（可选）"
              value={streamDesc}
              onChange={(e) => setStreamDesc(e.target.value)}
            />
            {streamLeader && (
              <input
                className="sf-input"
                placeholder="输入负责人会话名（必填）"
                aria-label="负责人会话名"
                value={streamLeaderSessionTitle}
                onChange={(e) => setStreamLeaderSessionTitle(e.target.value)}
              />
            )}
            <div style={{ display: "flex", justifyContent: "flex-end" }}>
              <button data-sf-cap="proj.stream.manage"
                type="button"
                className="sf-btn sf-btn-primary sf-btn-sm"
                disabled={!streamName.trim() || Boolean(streamLeader && !streamLeaderSessionTitle.trim()) || busy === "stream"}
                onClick={() => void handleCreateStream()}
              >
                <BusyLabel busy={busy === "stream"} pending="创建中…">+ 新增工作线</BusyLabel>
              </button>
            </div>
          </div>

          {detail.streams.map((s: StreamDto) => (
            <div key={s.streamId} className="sf-well" style={{ padding: "10px 12px", display: "flex", flexDirection: "column", gap: 7 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <strong style={{ fontSize: 13 }}>{s.name}</strong>
                <Badge tone={s.status === "active" ? "ok" : "neutral"}>{s.status === "active" ? "推进中" : "已归档"}</Badge>
              </div>
              {s.description && <div style={{ fontSize: 13, color: "var(--sf-ink-2)" }}>{s.description}</div>}
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                <SfSelect
                  ariaLabel="调整工作线负责人"
                  value={leaderEdit?.streamId === s.streamId ? leaderEdit.botId : (s.leaderBotId ?? "")}
                  options={botOptions}
                  onChange={(v) => setLeaderEdit({ streamId: s.streamId, botId: v, sessionTitle: "" })}
                  style={{ minWidth: 140 }}
                />
                <SfSelect
                  ariaLabel="调整工作线权重"
                  value={String(s.progressWeight ?? 30)}
                  options={WEIGHT_OPTIONS}
                  onChange={(v) => void handleStreamWeight(s.streamId, Number(v))}
                  style={{ minWidth: 100 }}
                />
              </div>
              {leaderEdit?.streamId === s.streamId && (
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                  <input
                    className="sf-input"
                    style={{ flex: 1, minWidth: 150 }}
                    placeholder={leaderEdit.botId ? "输入负责人会话名（必填）" : "清空负责人无需会话名"}
                    aria-label="负责人会话名"
                    value={leaderEdit.sessionTitle}
                    disabled={!leaderEdit.botId}
                    onChange={(e) =>
                      setLeaderEdit((prev) =>
                        prev && prev.streamId === s.streamId ? { ...prev, sessionTitle: e.target.value } : prev,
                      )
                    }
                  />
                  <button
                    type="button"
                    className="sf-btn sf-btn-primary sf-btn-sm"
                    disabled={Boolean(leaderEdit.botId && !leaderEdit.sessionTitle.trim())}
                    onClick={() => void handleStreamLeader(s.streamId, leaderEdit.botId, leaderEdit.sessionTitle)}
                  >
                    确认改派
                  </button>
                  <button type="button" className="sf-btn sf-btn-ghost sf-btn-sm" onClick={() => setLeaderEdit(null)}>
                    取消
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* ── 成果区目录配置（KR 的认可/验收/删除已在项目页外部直接操作） ── */}
      {!isCreateMode && detail && props.tab === "krs" && (
        <ArtifactRootsPanel
          projectKey={detail.project.key}
          detail={detail}
          onRefresh={props.onRefresh}
          onNotice={props.onNotice}
          onError={props.onError}
        />
      )}

      {/* ── Sessions Claim / Unclaim / Reassign / Sync ── */}
      {!isCreateMode && detail && props.tab === "sessions" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <div className="sf-chip-bar">
              <button className="sf-chip" data-active={!assigned} aria-pressed={!assigned} onClick={()=>setAssigned(false)}>待归入 {unassigned.length}</button>
              <button className="sf-chip" data-active={assigned} aria-pressed={assigned} onClick={()=>setAssigned(true)}>本项目 {detail.sessions.length}</button>
            </div>
            <button type="button" className="sf-btn sf-btn-sm" disabled={busy === "sync"} onClick={() => void handleSyncSessions()}>
              <BusyLabel busy={busy === "sync"} pending="同步中…">同步会话</BusyLabel>
            </button>
          </div>
          <input type="search" className="sf-input" value={find} onChange={e=>setFind(e.target.value)} aria-label="筛选会话" placeholder="输入会话标题、BOT 或路径" />
          <div className="sf-stream-caption" style={{ fontSize: 12, lineHeight: 1.6, color: "var(--sf-ink-3)" }}>
            会话归属只决定项目与工作线关联，不等于成员岗位；未绑定岗位的会话不能以成员身份发言或访问成员资料，需到「花名册」绑定岗位。
          </div>
          {(assigned || unassigned.length > 0) && !(assigned ? detail.sessions : unassigned).some(matches) && <div className="sf-logempty">没有匹配的会话</div>}
          {!assigned && (unassigned.length === 0 ? (
            <div className="sf-well" style={{ padding: 12, fontSize: 13, color: "var(--sf-ink-3)" }}>
              暂无待归入的会话。
            </div>
          ) : (
            unassigned.filter(matches).map((s) => {
              const binding = deriveSessionBinding(s.sessionUid, props.memberships);
              return (
                <div key={s.sessionUid} className="sf-well" style={{ padding: "9px 11px", display: "flex", flexDirection: "column", gap: 7 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, flexWrap: "wrap" }}>
                      <StatusDot tone={s.status === "active" ? "accent" : "neutral"} />
                      <strong style={{ fontSize: 13 }}>{s.title || s.sessionId}</strong>
                      <span className="sf-mono" title={s.sessionId} style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>#{shortHostSessionId(s.sessionId)}</span>
                      <Badge tone={binding.bound ? "accent" : "neutral"}>
                        {binding.bound
                          ? `已绑定岗位：${binding.roleLabel}${binding.streamName ? " · " + binding.streamName : ""}`
                          : "未绑定岗位 · 仅归属"}
                      </Badge>
                    </div>
                    <CoordTag>{s.botName}</CoordTag>
                  </div>
                  <div style={{ display: "flex", gap: 6, alignItems: "center", justifyContent: "space-between", flexWrap: "wrap" }}>
                    <SfSelect ariaLabel="归入目标工作线" value={claimByUid[s.sessionUid] ?? ""} options={streamOptions} onChange={id => setClaimByUid(prev => ({...prev,[s.sessionUid]:id}))} style={{ flex: 1, minWidth: 140 }} />
                    <button
                      type="button"
                      className="sf-btn sf-btn-primary sf-btn-sm"
                      disabled={busy === `claim:${s.sessionUid}`}
                      onClick={() => void handleClaimSession(s.sessionUid, claimByUid[s.sessionUid] || null)}
                    >
                      归入本项目
                    </button>
                  </div>
                </div>
              );
            })
          ))}
          {assigned && detail.sessions.filter(matches).map((s) => {
            const scope = classifySessionScope(s, props.memberships, detail.streams);
            const isPmBound = scope === "project_pm";
            const binding = deriveSessionBinding(s.sessionUid, props.memberships);
            return (
              <div key={s.sessionUid} className="sf-well" style={{ padding: "9px 11px", display: "flex", flexDirection: "column", gap: 7 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, flexWrap: "wrap" }}>
                    <StatusDot tone={s.status === "active" ? "accent" : s.status === "idle" ? "warn" : "neutral"} />
                    <strong style={{ fontSize: 13 }}>{s.title || s.sessionId}</strong>
                    <span className="sf-mono" title={s.sessionId} style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>#{shortHostSessionId(s.sessionId)}</span>
                    <Badge tone={binding.bound ? "accent" : "neutral"}>
                      {binding.bound
                        ? `已绑定岗位：${binding.roleLabel}${binding.streamName ? " · " + binding.streamName : ""}`
                        : "未绑定岗位 · 仅归属"}
                    </Badge>
                  </div>
                  {props.openSession && (
                    <button type="button" className="sf-btn sf-btn-sm" onClick={() => props.openSession!(s.sessionId)}>
                      进入会话
                    </button>
                  )}
                </div>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  {isPmBound ? (
                    <span
                      className="sf-crew-meta"
                      style={{ fontSize: 12, color: "var(--sf-ink-2)", padding: "4px 8px", borderRadius: 6, background: "var(--sf-zone-soft)" }}
                    >
                      项目经理会话
                    </span>
                  ) : detail.streams.length > 0 && (
                    <SfSelect ariaLabel="会话所属工作线" value={s.streamId ?? ""}
                      options={[{value:"",label:"未分配工作线"}, ...streamOptions.slice(1)]}
                      disabled={busy !== null} style={{ flex:1, minWidth:130 }}
                      onChange={id => { if (id !== (s.streamId ?? "")) void handleClaimSession(s.sessionUid, id || null); }} />
                  )}
                  <SfSelect
                    ariaLabel="切换执行 BOT"
                    value={s.botId}
                    options={botOptions.filter((o) => o.value !== "")}
                    onChange={(v) => void handleAssignBot(s.sessionUid, v)}
                    style={{ minWidth: 130 }}
                  />
                  <SfConfirmAction label="移出项目" confirmLabel="确认移出" onConfirm={() => handleUnclaimSession(s.sessionUid)} />
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* ── Runtime Location per Project Member Session ── */}
      {!isCreateMode && detail && props.tab === "runtime" && (
        <ProjectRuntimePanel
          projectKey={detail.project.key}
          memberships={props.memberships}
          onRefresh={props.onRefresh}
          onError={props.onError}
          onNotice={props.onNotice}
        />
      )}

      {/* ── Project Roots ── */}
      {!isCreateMode && detail && props.tab === "roots" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div className="sf-well" style={{ padding: 11, display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: "var(--sf-ink-2)" }}>关联本地工作目录</div>
            <input className="sf-input" placeholder="输入目录绝对路径" value={rootPath} onChange={(e) => setRootPath(e.target.value)} />
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              <input className="sf-input" style={{ flex: 1 }} placeholder="用途备注（如 主仓库）" value={rootLabel} onChange={(e) => setRootLabel(e.target.value)} />
              <SfSelect ariaLabel="绑定工作线" value={rootStream} options={streamOptions} onChange={setRootStream} style={{ minWidth: 130 }} />
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end" }}>
              <button data-sf-cap="proj.root.manage"
                type="button"
                className="sf-btn sf-btn-primary sf-btn-sm"
                disabled={!rootPath.trim() || busy === "root"}
                onClick={() => void handleAddRoot()}
              >
                + 关联目录
              </button>
            </div>
          </div>

          {detail.roots.map((r) => (
            <div key={r.rootId} className="sf-well" style={{ padding: "9px 11px", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <strong style={{ fontSize: 13 }}>{r.label}</strong>
                  {r.streamName && <Badge tone="accent">{r.streamName}</Badge>}
                </div>
                <div className="sf-mono" style={{ fontSize: 13, color: "var(--sf-ink-3)", wordBreak: "break-all" }}>{r.path}</div>
              </div>
              <SfConfirmAction label="解除" confirmLabel="确认解除" onConfirm={() => handleRemoveRoot(r.rootId)} />
            </div>
          ))}
        </div>
      )}

      {/* ── Project Settings (Inline Rename, Type, Status, Governance, Delete) ── */}
      {!isCreateMode && detail && props.tab === "settings" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <div className="sf-well" style={{ padding: 12, display: "flex", flexDirection: "column", gap: 10 }}>
            <div data-sf-cap="proj.edit" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <span style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>项目名称</span>
              <SfInlineEdit
                value={detail.project.name}
                style={{ fontSize: 13, fontWeight: 700 }}
                onCommit={(next) => handlePatchProject({ name: next }, "修改项目名称")}
              />
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <span style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>项目类型</span>
              <SfSelect
                ariaLabel="项目类型"
                value={detail.project.type}
                options={TYPE_OPTIONS}
                onChange={(v) => void handlePatchProject({ type: v }, "切换项目类型")}
                style={{ minWidth: 130 }}
              />
            </div>
            <div data-sf-cap="proj.archive" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <span style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>推进状态</span>
              <SfSelect
                ariaLabel="项目状态"
                value={detail.project.status}
                options={STATUS_OPTIONS}
                onChange={(v) => void handlePatchProject({ status: v }, "更新项目状态")}
                style={{ minWidth: 130 }}
              />
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <span style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>负责人优先答复</span>
              <button
                type="button"
                className={`sf-btn sf-btn-sm ${detail.project.leaderQuestionIntercept ? "sf-btn-primary" : ""}`}
                disabled={busy === "gov"}
                onClick={() => void handleToggleGovernance()}
              >
                {detail.project.leaderQuestionIntercept ? "已开启" : "已关闭"}
              </button>
            </div>
          </div>

          <div
            style={{
              padding: 12,
              borderRadius: 6,
              border: "1px solid var(--sf-danger-border)",
              background: "var(--sf-danger-soft)",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: 10,
            }}
          >
            <div>
              <div style={{ fontSize: 13, fontWeight: 700, color: "var(--sf-danger)" }}>删除项目</div>
              <div style={{ fontSize: 13, color: "var(--sf-ink-2)" }}>仅移除项目记录，不会删除本地文件。</div>
            </div>
            <SfConfirmAction
              label="删除项目"
              confirmLabel="确认删除"
              busy={busy === "delete"}
              onConfirm={handleDeleteProject}
            />
          </div>
        </div>
      )}
    </SfGlassDrawer>
  );
}
